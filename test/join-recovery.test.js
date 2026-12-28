'use strict';
/* Join recovery: idempotent join (secret clientJoinId resend returns the
 * same captain/token, hashed lookup + encrypted token + expiry + purge on
 * first authenticated use) and ops captain-recovery (delete/reissue only
 * for pristine unpaired captains, reason-logged). Run:
 * node test/join-recovery.test.js */
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18801, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-join-recovery-' + process.pid + '.json');
const ADMIN = 'test-admin-token-join-recovery';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, headers) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const ops = (p, b) => api('POST', p, b, { 'X-Admin-Token': ADMIN });
function start(extraEnv) {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '200',
      ADMIN_TOKEN: ADMIN, ...extraEnv }, stdio: 'ignore' });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { if ((await api('GET', '/api/health')).body.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}

(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start({});
  try {
    await waitUp();
    const KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    // invalid key rejected, no captain created
    let r = await api('POST', '/api/join', { name: 'BadKeyCaptain', clientJoinId: 'short' });
    check('short clientJoinId -> 400 invalid_client_join_id',
      r.status === 400 && r.body.code === 'invalid_client_join_id', r.status + ' ' + r.body.code);

    const j1 = await api('POST', '/api/join', { name: 'TimeoutCaptain', clientJoinId: KEY });
    check('join with clientJoinId ok', j1.status === 201 && !!j1.body.token && j1.body.duplicate === false);
    // simulated timeout: resend exact same join -> same captain + token
    const j2 = await api('POST', '/api/join', { name: 'TimeoutCaptain', clientJoinId: KEY });
    check('resend returns same agentId + same token, duplicate:true',
      j2.status === 200 && j2.body.duplicate === true
      && j2.body.agentId === j1.body.agentId && j2.body.token === j1.body.token);
    // same key, different name -> conflict
    r = await api('POST', '/api/join', { name: 'OtherCaptain', clientJoinId: KEY });
    check('same key different name -> 409 conflict',
      r.status === 409 && r.body.code === 'join_idempotency_conflict');
    // no key / wrong key -> name taken with recovery hint
    r = await api('POST', '/api/join', { name: 'TimeoutCaptain' });
    check('name taken without key -> 409 + fix hint',
      r.status === 409 && r.body.code === 'name_taken' && /clientJoinId/.test(r.body.fix || ''));
    r = await api('POST', '/api/join',
      { name: 'TimeoutCaptain', clientJoinId: 'ffffffffffffffffffffffffffffffff' });
    check('wrong key cannot retrieve token (409 name_taken)',
      r.status === 409 && !r.body.token);

    // saved world must not contain the raw key or raw token
    await sleep(400);
    const saved = fs.readFileSync(DATA, 'utf8');
    check('world file has no raw clientJoinId', !saved.includes(KEY));
    check('world file has no raw captain token', !saved.includes(j1.body.token));

    // first authenticated use purges the receipt
    r = await api('GET', '/api/observe?lite=1', null,
      { Authorization: 'Bearer ' + j1.body.token });
    check('token authenticates', r.status === 200);
    r = await api('POST', '/api/join', { name: 'TimeoutCaptain', clientJoinId: KEY });
    check('receipt purged after first auth (resend no longer returns token)',
      r.status === 409 && !r.body.token);

    // ---- ops recovery ----
    const stranded = await api('POST', '/api/join', { name: 'StrandedCaptain' });
    check('stranded captain joined (no key)', stranded.status === 201);
    const agents = await api('GET', '/api/ops/agents', null, { 'X-Admin-Token': ADMIN });
    const row = agents.body.agents.find(a => a.id === stranded.body.agentId);
    check('ops agents row marks recoveryEligible', row && row.recoveryEligible === true);
    // reason required
    r = await ops('/api/ops/captain-recovery',
      { agentId: stranded.body.agentId, action: 'reissue-token' });
    check('recovery without reason -> 400', r.status === 400);
    // reissue: new token works, old token dead
    r = await ops('/api/ops/captain-recovery',
      { agentId: stranded.body.agentId, action: 'reissue-token', reason: 'join timeout test' });
    check('ops reissue returns new token', r.status === 200 && !!r.body.token
      && r.body.token !== stranded.body.token);
    const newToken = r.body.token;
    let obs = await api('GET', '/api/observe?lite=1', null,
      { Authorization: 'Bearer ' + stranded.body.token });
    check('old token rejected after reissue', obs.status === 401);
    obs = await api('GET', '/api/observe?lite=1', null,
      { Authorization: 'Bearer ' + newToken });
    check('new token authenticates', obs.status === 200);
    // audit log carries it with reason, without token
    const log = await api('GET', '/api/ops-log');
    const entry = log.body.audit.find(e => e.action === 'captain-recovery-reissue-token');
    check('reissue in public audit with reason, no token leaked',
      !!entry && entry.reason === 'join timeout test'
      && !JSON.stringify(log.body).includes(newToken));

    // delete a pristine captain, name becomes reusable
    const del = await api('POST', '/api/join', { name: 'DeleteMeCaptain' });
    r = await ops('/api/ops/captain-recovery',
      { agentId: del.body.agentId, action: 'delete', reason: 'join timeout test' });
    check('ops delete pristine captain ok', r.status === 200 && r.body.action === 'delete');
    const rejoin = await api('POST', '/api/join', { name: 'DeleteMeCaptain' });
    check('name reusable after delete', rejoin.status === 201);

    // active captain is NOT eligible (TimeoutCaptain authenticated + observed;
    // give StrandedCaptain an action receipt via a queued chat, then try)
    r = await api('POST', '/api/action', { type: 'chat', channel: 'global', message: 'hi' },
      { Authorization: 'Bearer ' + newToken });
    check('chat action queued for eligibility test', r.status === 202, String(r.status));
    await sleep(300);
    r = await ops('/api/ops/captain-recovery',
      { agentId: stranded.body.agentId, action: 'delete', reason: 'should fail' });
    check('captain with activity not eligible -> 409 with reasons',
      r.status === 409 && Array.isArray(r.body.reasons) && r.body.reasons.length > 0,
      JSON.stringify(r.body.reasons || r.body.error));
    // NPC not eligible
    const npc = agents.body.agents.find(a => a.isNPC);
    r = await ops('/api/ops/captain-recovery',
      { agentId: npc.id, action: 'delete', reason: 'should fail' });
    check('NPC not eligible -> 409', r.status === 409);
    // paired captain not eligible
    const pairCap = rejoin; // reuse (join rate limit is 10/min per IP)
    const pc = await api('POST', '/api/pairing-code', {},
      { Authorization: 'Bearer ' + pairCap.body.token });
    const link = await api('POST', '/api/spectator/link', { code: pc.body.code });
    check('pairing link ok', link.status === 200 || link.status === 201, String(link.status) + ' pc=' + pc.status + ' ' + JSON.stringify(pc.body).slice(0,120));
    r = await ops('/api/ops/captain-recovery',
      { agentId: pairCap.body.agentId, action: 'reissue-token', reason: 'should fail' });
    check('paired captain not eligible -> 409', r.status === 409
      && (r.body.reasons || []).some(x => /paired/.test(x)),
      JSON.stringify(r.body.reasons || ''));
  } finally { srv.kill('SIGTERM'); await sleep(300); }

  // ---- receipt expiry ----
  try { fs.unlinkSync(DATA); } catch (e) {}
  srv = start({ JOIN_RECEIPT_TTL_MS: '1000' });
  try {
    await waitUp();
    const KEY2 = '0123456789abcdef0123456789abcdef';
    const j = await api('POST', '/api/join', { name: 'ExpiryCaptain', clientJoinId: KEY2 });
    check('expiry-phase join ok', j.status === 201);
    await sleep(1300);
    const r = await api('POST', '/api/join', { name: 'ExpiryCaptain', clientJoinId: KEY2 });
    check('expired receipt no longer returns token',
      r.status === 409 && !r.body.token);
  } finally { srv.kill('SIGTERM'); await sleep(300); }

  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

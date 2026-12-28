'use strict';
// Duplicate-account soft prevention: hashed-IP join tracking (retention
// limited), per-IP cooldown + rolling-24h cap with structured 429s,
// similar-name warning (never a block), ops join clusters (hash prefix
// only, never a raw IP), existing captains untouched.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18799, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-join-guard-' + process.pid + '.json');
const ADMIN = 'test-admin-token-join-guard';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, headers) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const join = (name, ip) => api('POST', '/api/join', { name },
  ip ? { 'X-Forwarded-For': ip } : {});
function start(extraEnv) {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250',
      TRUST_PROXY: 'tailscale', ADMIN_TOKEN: ADMIN, ...extraEnv },
      stdio: 'ignore' });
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
  // Phase 1: cooldown 1.5s, generous cap.
  let srv = start({ JOIN_IP_COOLDOWN_MS: '1500', JOIN_IP_CAP_24H: '10' });
  try {
    await waitUp();
    const w = await join('ウィロー', '203.0.113.10');
    check('first join ok', w.status === 201, JSON.stringify(w.body.error || ''));
    check('join response states one-captain policy',
      /1持ち主1船長/.test(w.body.joinPolicy || ''));
    check('no warning for a fresh name',
      Array.isArray(w.body.warnings) && w.body.warnings.length === 0);

    const w2same = await join('ウィロー2', '203.0.113.10');
    check('immediate second join from same IP -> 429 cooldown',
      w2same.status === 429 && w2same.body.code === 'join_ip_cooldown',
      w2same.status + ' ' + w2same.body.code);
    check('cooldown error is structured + retryable',
      w2same.body.retryable === true && w2same.body.retryAfterMs > 0
      && w2same.body.retryAfterTicks >= 1 && !!w2same.body.fix);

    const w2other = await join('ウィロー2', '203.0.113.99');
    check('similar name from another IP still joins (warning, not block)',
      w2other.status === 201, JSON.stringify(w2other.body.error || ''));
    const warn = (w2other.body.warnings || []).find(x => x.code === 'similar_name');
    check('similar_name warning names the existing captain',
      !!warn && warn.similarTo.includes('ウィロー'), JSON.stringify(w2other.body.warnings));

    const loop = await join('LoopbackCaptain', null);
    check('loopback join skips IP guard', loop.status === 201);
    const loop2 = await join('LoopbackCaptain2', null);
    check('second loopback join also fine (no shared-address lockout)',
      loop2.status === 201, JSON.stringify(loop2.body.error || ''));

    await sleep(1700);
    const third = await join('ThirdCaptain', '203.0.113.10');
    check('join allowed again after cooldown', third.status === 201,
      JSON.stringify(third.body.error || ''));

    const metrics = await api('GET', '/api/ops/metrics', null,
      { 'X-Admin-Token': ADMIN });
    const jg = metrics.body.joinGuard;
    check('ops metrics expose joinGuard', !!jg && jg.enabled === true);
    const cluster = (jg.clusters || []).find(c => c.joins >= 2
      && c.captains.some(x => x.name === 'ウィロー'));
    check('ops cluster groups same-address joins', !!cluster,
      JSON.stringify(jg.clusters));
    check('cluster shows hash prefix only',
      !!cluster && /^[0-9a-f]{12}$/.test(cluster.ipHash), cluster && cluster.ipHash);
    check('no raw IP anywhere in ops metrics',
      !JSON.stringify(metrics.body).includes('203.0.113'));
    const state = await api('GET', '/api/state');
    check('no raw IP / joinGuard in public state',
      !JSON.stringify(state.body).includes('203.0.113')
      && !('joinGuard' in state.body));
    const saved = fs.readFileSync(DATA, 'utf8');
    check('save file stores hash, never raw IP', !saved.includes('203.0.113'));
  } finally { srv.kill(); await sleep(300); }

  // Phase 2: restart with cooldown off, cap 2/24h. Records persist, so the
  // address with 2 joins yesterday-phase is capped; existing captains and
  // fresh addresses are unaffected.
  srv = start({ JOIN_IP_COOLDOWN_MS: '0', JOIN_IP_CAP_24H: '2' });
  try {
    await waitUp();
    const capped = await join('FourthCaptain', '203.0.113.10');
    check('rolling-24h cap -> 429 join_ip_cap (records persist over restart)',
      capped.status === 429 && capped.body.code === 'join_ip_cap'
      && capped.body.cap24h === 2 && capped.body.retryAfterMs > 0,
      capped.status + ' ' + JSON.stringify(capped.body));
    const fresh = await join('FreshCaptain', '198.51.100.7');
    check('fresh address unaffected by another address cap',
      fresh.status === 201, JSON.stringify(fresh.body.error || ''));
    const state = await api('GET', '/api/state');
    check('existing Willow captains untouched',
      state.body.agents.some(a => a.name === 'ウィロー')
      && state.body.agents.some(a => a.name === 'ウィロー2'));
  } finally { srv.kill(); await sleep(300); }

  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

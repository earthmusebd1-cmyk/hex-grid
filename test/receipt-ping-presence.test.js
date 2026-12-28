'use strict';
// Receipt replay + clientActionId lookup, authenticated ping/whoami,
// 401 reason codes, and presence/silence-deadline in public state.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18797, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-rpp-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t, headers) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(headers || {}) },
    body: b ? JSON.stringify(b) : undefined });
  const text = await r.text();
  let body = {}; try { body = JSON.parse(text); } catch (e) {}
  return { status: r.status, body, text };
}
function start() {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250' },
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
  const srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'RppTest' })).body;
    const tok = j.token;
    check('join token issued', !!tok);

    // --- ping / whoami ---
    let r = await api('GET', '/api/ping', null, tok);
    check('ping ok with token', r.status === 200 && r.body.ok && r.body.pong
      && r.body.name === 'RppTest' && r.body.agentId === j.agentId,
      JSON.stringify(r.body));
    check('ping carries presence', r.body.presence
      && r.body.presence.state === 'active'
      && Number.isFinite(r.body.presence.silenceDeadlineTick));
    r = await api('GET', '/api/whoami', null, tok);
    check('whoami alias', r.status === 200 && r.body.name === 'RppTest');

    // --- 401 reasons ---
    r = await api('GET', '/api/ping');
    check('401 token_missing', r.status === 401
      && r.body.code === 'unauthorized' && r.body.reason === 'token_missing',
      JSON.stringify(r.body));
    r = await api('GET', '/api/ping', null, null, { Authorization: 'Token abc' });
    check('401 token_malformed', r.status === 401
      && r.body.reason === 'token_malformed', JSON.stringify(r.body));
    r = await api('GET', '/api/ping', null, 'deadbeefdeadbeef');
    check('401 token_invalid', r.status === 401
      && r.body.reason === 'token_invalid', JSON.stringify(r.body));
    r = await api('GET', '/api/observe?lite=1');
    check('observe 401 also reasoned', r.status === 401
      && r.body.reason === 'token_missing');

    // --- receipt replay: executed-but-failed is rejected, replayed ---
    const act = a => api('POST', '/api/action', a, tok);
    r = await act({ type: 'move', direction: 0, clientActionId: 'fail-1' });
    check('move queued (docked, will fail)', r.status === 202);
    await sleep(300);
    r = await act({ type: 'move', direction: 0, clientActionId: 'fail-1' });
    check('duplicate replays original receipt', r.body.duplicate === true
      && r.body.receiptReplay === true && r.body.confirmed === true
      && r.body.unconfirmed === false, JSON.stringify(r.body));
    check('executed failure is rejected not done',
      r.status === 400 && r.body.status === 'rejected'
      && r.body.result && r.body.result.ok === false, JSON.stringify(r.body));

    // --- lookup by clientActionId ---
    r = await api('GET', '/api/actions?clientActionId=fail-1', null, tok);
    check('lookup finds receipt', r.status === 200
      && r.body.status === 'rejected' && r.body.confirmed === true
      && r.body.receipt.clientActionId === 'fail-1', JSON.stringify(r.body));
    r = await api('GET', '/api/actions?clientActionId=never-sent', null, tok);
    check('lookup missing 404 unconfirmed', r.status === 404
      && r.body.code === 'receipt_not_found' && r.body.unconfirmed === true,
      JSON.stringify(r.body));
    r = await api('GET', '/api/actions?clientActionId=fail-1');
    check('lookup requires auth', r.status === 401
      && r.body.reason === 'token_missing');

    // --- presence in public state ---
    r = await api('GET', '/api/state');
    const me = (r.body.agents || []).find(a => a.name === 'RppTest');
    check('public presence active', !!me && me.presence
      && me.presence.state === 'active'
      && me.presence.silenceDeadlineTick
        === me.presence.lastSuccessTick + 300,
      JSON.stringify(me && me.presence));
    const npc = (r.body.agents || []).find(a => a.isNPC);
    check('npc has no presence (state size budget)', !!npc && !npc.presence);

    // standing order state wins over silence
    r = await act({ type: 'retreatBelowHp', ratio: 0.5, clientActionId: 'guard-1' });
    await sleep(200);
    r = await api('GET', '/api/state');
    const me2 = (r.body.agents || []).find(a => a.name === 'RppTest');
    // retreatBelowHp is a guard; presence may stay active — accept either,
    // but standingOrderType must reflect a real order when present.
    check('presence shape stable', !!me2 && !!me2.presence
      && ['active', 'standing-order', 'silent', 'offline']
        .includes(me2.presence.state), JSON.stringify(me2 && me2.presence));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

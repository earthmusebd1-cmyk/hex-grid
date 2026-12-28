'use strict';
/* Ship insurance + ops event warning/cancel + corp wallet spam fix. */
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18791, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-insurance-test-' + process.pid + '.json');
const ADMIN = 'test-admin-token-0123456789abcdef';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) failures++; };
async function api(method, p, body, headers) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data = {}; try { data = JSON.parse(text); } catch (e) {}
  return { status: res.status, data };
}
const ops = (p, body) => api('POST', p, body, { 'X-Admin-Token': ADMIN });
async function act(token, action) {
  await api('POST', '/api/action', action, { Authorization: 'Bearer ' + token });
  await sleep(120);
  return (await api('GET', '/api/observe?compact=1', null, { Authorization: 'Bearer ' + token })).data;
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40', DATA_FILE: DATA, ADMIN_TOKEN: ADMIN },
      stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    for (let i = 0; i < 100; i++) { try { if ((await api('GET', '/api/health')).data.ok) break; } catch (e) {} await sleep(100); }
    const join = await api('POST', '/api/join', { name: 'InsurancePilot' });
    const token = join.data.token;
    let obs = (await api('GET', '/api/observe?compact=1', null, { Authorization: 'Bearer ' + token })).data;
    check('observe.insurance quotes', obs.insurance && obs.insurance.plans.length === 3
      && obs.insurance.insuredValue.total > 2000
      && obs.insurance.plans.find(p => p.id === 'basic').premium
        === Math.ceil(obs.insurance.insuredValue.total * 0.05),
      JSON.stringify(obs.insurance && obs.insurance.plans));

    // corp wallet: fractional amounts floor to integer CR (no 0.01 spam)
    const token2 = (await api('POST', '/api/join', { name: 'CorpPilot' })).data.token;
    obs = await act(token2, { type: 'createCorp', name: '保険テスト商会', ticker: 'INS' });
    const iskAfterCorp = obs.self.isk;
    obs = await act(token2, { type: 'donateCorpWallet', amount: 0.01 });
    check('donate floors to 1 CR', obs.self.isk === iskAfterCorp - 1, iskAfterCorp + '->' + obs.self.isk);
    obs = await act(token2, { type: 'withdrawCorpWallet', amount: 0.01 });
    check('withdraw floors to 1 CR', obs.self.isk === iskAfterCorp, 'isk=' + obs.self.isk);

    // default pirate incursion: 300-tick warning, nothing spawned yet
    const chunkBefore = (await api('GET', '/api/chunk?region=main&cx=13&cy=12')).data;
    let r = await ops('/api/ops/event', { kind: 'pirateIncursion', region: 'main', cx: 13, cy: 12,
      count: 6, strength: 1, durationTicks: 3600, reason: '予告テスト' });
    check('incursion defaults to warning phase', r.status === 201
      && r.data.event.phase === 'warning' && r.data.event.startsInTicks === 300,
      JSON.stringify(r.data.event));
    const chunkWarn = (await api('GET', '/api/chunk?region=main&cx=13&cy=12')).data;
    check('no pirates spawned during warning', chunkWarn.pirates.length === chunkBefore.pirates.length);
    obs = (await api('GET', '/api/observe?compact=1', null, { Authorization: 'Bearer ' + token })).data;
    check('observe warning + upcomingOpsEvents', obs.upcomingOpsEvents.length === 1
      && obs.warnings.some(w => w.code === 'ops-event-warning'),
      JSON.stringify(obs.warnings.map(w => w.code)));
    const state = (await api('GET', '/api/state')).data;
    check('spectator state shows warning countdown', state.activeOpsEvents.some(e =>
      e.phase === 'warning' && e.startsInTicks > 0));
    r = await ops('/api/ops/event/cancel', { eventId: r.data.event.id, reason: '取消テスト' });
    check('cancel warning event', r.status === 200 && r.data.phase === 'warning');

    // short warning activates and spawns
    r = await ops('/api/ops/event', { kind: 'pirateIncursion', region: 'main', cx: 13, cy: 12,
      count: 20, strength: 3, durationTicks: 3600, warningTicks: 5, reason: '開始テスト' });
    const evId = r.data.event.id;
    check('short-warning event scheduled', r.status === 201 && r.data.event.phase === 'warning');
    await sleep(600);
    const chunkActive = (await api('GET', '/api/chunk?region=main&cx=13&cy=12')).data;
    check('event activates after warning', chunkActive.pirates.length > chunkBefore.pirates.length,
      chunkBefore.pirates.length + '->' + chunkActive.pirates.length);

    // buy basic insurance then fly east into the incursion
    obs = await act(token, { type: 'buyInsurance', plan: 'basic' });
    check('buyInsurance at station', obs.self.lastResult.ok
      && obs.insurance.active && obs.insurance.active.payout > 1000,
      obs.self.lastResult.message);
    check('tutorial insurance step judged', obs.tutorial.steps.find(s => s.id === 'insurance').completed);
    const iskInsured = obs.self.isk;
    obs = await act(token, { type: 'undock' });
    let died = false;
    for (let i = 0; i < 300 && !died; i++) {
      obs = await act(token, { type: 'move', direction: 0 });
      if (obs.self.docked && obs.self.isk > iskInsured) died = true;
      if (obs.self.lastResult && /保険金/.test(obs.self.lastResult.message)) died = true;
    }
    check('insurance payout on sinking', died && obs.self.isk > iskInsured + 1000
      && !obs.insurance.active, 'isk ' + iskInsured + '->' + obs.self.isk);

    // cancel active event despawns its pirates
    r = await ops('/api/ops/event/cancel', { eventId: evId, reason: '終了テスト' });
    check('cancel active event', r.status === 200 && r.data.phase === 'active');
    const chunkAfter = (await api('GET', '/api/chunk?region=main&cx=13&cy=12')).data;
    check('event pirates despawned', !chunkAfter.pirates.some(p => String(p.id).startsWith(evId)));
  } finally {
    server.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();

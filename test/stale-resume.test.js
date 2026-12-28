'use strict';
// Stale-write guard (expectedTick/maxAgeTicks -> stale_decision) and the
// captain resume capsule (GET /api/resume, ~4KB).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18797, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-stale-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}) },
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
  let srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'StaleTest' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('StaleTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(200);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'StaleTest');
    agent.docked = true; agent.dockedAt = 'station'; agent.isk = 5000;
    agent.cargo = { veldspar: 10 };
    agent.standingOrder = { type: 'mineUntilFull', setTick: 0, generation: 7 };
    agent.orderGenerationSeq = 7;
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();
    const act = a => api('POST', '/api/action', a, tok);
    const obs = async () => (await api('GET', '/api/observe?compact=1', null, tok)).body;
    const cargo = async () => (await obs()).self.cargoDetail.veldspar || 0;
    await sleep(300); // let tick advance past 0

    // --- stale at queue time: 409 stale_decision, nothing sold, id reusable ---
    let r = await act({ type: 'sell', itemType: 'veldspar', qty: 4,
      expectedTick: 0, maxAgeTicks: 0, clientActionId: 'stale-1' });
    check('stale sell 409', r.status === 409, JSON.stringify(r.body));
    check('code stale_decision + fields', r.body.code === 'stale_decision'
      && r.body.field === 'expectedTick' && r.body.ageTicks > 0
      && r.body.maxAgeTicks === 0 && !!r.body.fix, JSON.stringify(r.body));
    check('cargo untouched after stale rejection', (await cargo()) === 10);
    // same clientActionId with a fresh decision executes (id not consumed)
    const freshTick = (await obs()).tick;
    r = await act({ type: 'sell', itemType: 'veldspar', qty: 4,
      expectedTick: freshTick, maxAgeTicks: 1000, clientActionId: 'stale-1' });
    check('same id + fresh expectedTick queued', r.status === 202, JSON.stringify(r.body));
    await sleep(200);
    check('fresh sell executed once (cargo 10->6)', (await cargo()) === 6);

    // --- default maxAge (10) applies when only expectedTick given ---
    r = await act({ type: 'sell', itemType: 'veldspar', qty: 1, expectedTick: 0 });
    check('expectedTick only: default maxAge rejects old decision',
      r.status === 409 && r.body.code === 'stale_decision'
      && r.body.maxAgeTicks === 10, JSON.stringify(r.body));

    // --- invalid guard shapes ---
    r = await act({ type: 'sell', expectedTick: -1 });
    check('negative expectedTick 400 invalid_expected_tick',
      r.status === 400 && r.body.code === 'invalid_expected_tick', JSON.stringify(r.body));
    r = await act({ type: 'sell', expectedTick: 999999999 });
    check('future expectedTick 400 invalid_expected_tick',
      r.status === 400 && r.body.code === 'invalid_expected_tick', JSON.stringify(r.body));
    r = await act({ type: 'sell', maxAgeTicks: 5 });
    check('maxAgeTicks without expectedTick 400 invalid_stale_guard',
      r.status === 400 && r.body.code === 'invalid_stale_guard', JSON.stringify(r.body));
    r = await act({ type: 'sell', expectedTick: 0, maxAgeTicks: -3 });
    check('negative maxAgeTicks 400 invalid_max_age_ticks',
      r.status === 400 && r.body.code === 'invalid_max_age_ticks', JSON.stringify(r.body));
    r = await act({ type: 'sell', expectdTick: 0 });
    check('typo expectdTick still unknown_field with hint',
      r.status === 400 && r.body.code === 'unknown_field'
      && /expectedTick/.test(r.body.fix || ''), JSON.stringify(r.body));

    // --- reversible action: guard fields accepted, not enforced ---
    r = await act({ type: 'wait', expectedTick: 0, maxAgeTicks: 0 });
    check('wait with stale guard still queued (irreversible-only)',
      r.status === 202, JSON.stringify(r.body));
    await sleep(200);

    // arm a standing order: a stale action must not cancel it
    r = await act({ type: 'mineUntilFull' });
    check('standing order armed', r.status === 202, JSON.stringify(r.body));
    await sleep(200);

    // --- stale at execution time: fresh at queue, too old by next tick ---
    let queued = false;
    for (let i = 0; i < 30 && !queued; i++) {
      const t = (await api('GET', '/api/health')).body.tick;
      r = await act({ type: 'sell', itemType: 'veldspar', qty: 2,
        expectedTick: t, maxAgeTicks: 0, clientActionId: 'stale-exec-' + i });
      if (r.status === 202) queued = true; else await sleep(90);
    }
    check('maxAgeTicks=0 sell queued while fresh', queued, JSON.stringify(r.body));
    await sleep(250);
    const o = await obs();
    check('execution-time stale in lastResult',
      o.self.lastResult && o.self.lastResult.ok === false
      && o.self.lastResult.code === 'stale_decision'
      && o.self.lastResult.ageTicks >= 1, JSON.stringify(o.self.lastResult));
    check('cargo untouched by execution-stale sell', (await cargo()) === 6);
    check('standing order not cancelled by stale action',
      !!(o.self.standingOrder && o.self.standingOrder.type === 'mineUntilFull'),
      JSON.stringify(o.self.standingOrder));

    // --- resume capsule ---
    r = await api('GET', '/api/resume', null, tok);
    check('resume 200', r.status === 200, r.text.slice(0, 200));
    check('resume ~4KB or less', Buffer.byteLength(r.text) <= 4608,
      Buffer.byteLength(r.text) + ' bytes');
    const cap = r.body;
    check('capsule identity/ship/wallet', cap.kind === 'captain-resume-capsule'
      && cap.captain.name === 'StaleTest' && cap.captain.shipClass === 'frigate'
      && cap.captain.docked === true && cap.captain.isk >= 5000,
      JSON.stringify(cap.captain));
    check('capsule standing order + tutorial nextStep',
      cap.standingOrder && cap.standingOrder.type === 'mineUntilFull'
      && cap.tutorial && 'nextStep' in cap.tutorial, JSON.stringify(cap.tutorial));
    check('capsule lastResult + recentRejections carry stale_decision',
      cap.lastResult && cap.lastResult.code === 'stale_decision'
      && Array.isArray(cap.recentRejections)
      && cap.recentRejections.some(x => x.code === 'stale_decision'),
      JSON.stringify(cap.recentRejections));
    check('capsule warnings/jobs/links present',
      Array.isArray(cap.warnings) && Array.isArray(cap.jobs)
      && cap.links && cap.links.observe === '/api/observe?compact=1');
    r = await api('GET', '/api/resume');
    check('resume without token 401 unauthorized',
      r.status === 401 && r.body.code === 'unauthorized', JSON.stringify(r.body));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

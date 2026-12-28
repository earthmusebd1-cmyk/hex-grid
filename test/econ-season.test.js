'use strict';
// Faucet/drain economy ledger in ops metrics + weekly seasonal rankings
// (composite score, ship-class/newcomer divisions, world not reset).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18798, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-econ-' + process.pid + '.json');
const ADMIN = 'test-admin-token';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t, admin) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}),
      ...(admin ? { 'X-Admin-Token': ADMIN } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  const text = await r.text();
  let body = {}; try { body = JSON.parse(text); } catch (e) {}
  return { status: r.status, body, text };
}
function start() {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '20', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250',
      ADMIN_TOKEN: ADMIN, SEASON_TICKS: '400', ECON_LEDGER_SAMPLE_TICKS: '10' },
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
    const j = (await api('POST', '/api/join', { name: 'EconTest' })).body;
    const tok = j.token;
    check('join returns token', !!tok);
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('EconTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(200);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'EconTest');
    agent.docked = true; agent.dockedAt = 'station'; agent.isk = 5000;
    agent.cargo = { veldspar: 20 };
    world.tick = 300; // season 0, rolls over at tick 400
    delete world.season;
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();
    const act = a => api('POST', '/api/action', a, tok);
    const obs = async () => (await api('GET', '/api/observe?compact=1', null, tok)).body;
    await sleep(200);

    // faucet: instant sell; drain: module purchase
    let r = await act({ type: 'sell', itemType: 'veldspar', qty: 10 });
    check('sell queued', r.status === 202 || r.status === 200, r.status);
    await sleep(300);
    let o = await obs();
    check('sell executed', o.self.lastResult && o.self.lastResult.ok,
      o.self.lastResult && o.self.lastResult.message);
    r = await act({ type: 'buyModule', itemType: 'smallRailgun' });
    await sleep(300);
    o = await obs();
    check('buyModule executed', o.self.lastResult && o.self.lastResult.ok,
      o.self.lastResult && o.self.lastResult.message);

    // ops ledger
    const m = (await api('GET', '/api/ops/metrics', null, null, true)).body;
    const led = m.econLedger;
    check('ledger present in ops metrics', !!led);
    const faucetCat = c => (led.faucet.find(x => x.category === c) || {}).amount || 0;
    const drainCat = c => (led.drain.find(x => x.category === c) || {}).amount || 0;
    check('faucet instantSell recorded', faucetCat('instantSell') > 0, faucetCat('instantSell'));
    check('faucet startingGrant recorded', faucetCat('startingGrant') >= 600, faucetCat('startingGrant'));
    check('drain purchases recorded', drainCat('purchases') > 0, drainCat('purchases'));
    check('ledger totals consistent',
      led.faucetTotal === led.faucet.reduce((s, x) => s + x.amount, 0)
      && led.drainTotal === led.drain.reduce((s, x) => s + x.amount, 0)
      && led.net === led.faucetTotal - led.drainTotal);
    check('ledger ratio computed', typeof led.ratio === 'number' && led.ratio > 0, led.ratio);
    check('ledger history sampled', Array.isArray(led.history) && led.history.length >= 1,
      led.history && led.history.length);
    check('ledger categories labelled', led.faucet.every(x => x.label) && led.drain.every(x => x.label));

    // seasonal rankings in public state
    const st = (await api('GET', '/api/state')).body;
    const se = st.season;
    check('season present in state', !!se && se.id === 0, se && se.id);
    const row = se.standings.find(x => x.name === 'EconTest');
    check('captain in standings', !!row);
    check('score from season deltas', row && row.earnedDelta > 0 && row.score >= row.earnedDelta,
      row && (row.score + '/' + row.earnedDelta));
    check('newcomer division includes captain',
      se.divisions.newcomer.some(x => x.name === 'EconTest'));
    check('ship-class division present',
      !!(se.divisions.byShipClass.frigate || []).length);
    check('honored top-20% flagged', se.standings[0].honored === true);
    check('season remaining ticks', se.remainingTicks > 0 && se.remainingTicks <= 400,
      se.remainingTicks);

    // rollover: wait past tick 400, world/agent persists, standings reset
    let se2 = null;
    for (let i = 0; i < 60; i++) {
      const s2 = (await api('GET', '/api/state')).body;
      if (s2.season && s2.season.id === 1) { se2 = s2.season; break; }
      await sleep(200);
    }
    check('season rolled over to 1', !!se2);
    check('champion archived', !!se2 && se2.champions.length === 1
      && se2.champions[0].seasonId === 0 && se2.champions[0].top.length >= 1);
    const row2 = se2 && se2.standings.find(x => x.name === 'EconTest');
    check('world not reset (captain/assets persist)', !!row2 && row2.assets > 0,
      row2 && row2.assets);
    check('season deltas reset after rollover', !!row2 && row2.earnedDelta === 0,
      row2 && row2.earnedDelta);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

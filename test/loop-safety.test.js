'use strict';
// loopOrder safety stops (2026-12-28 incidents): movement failures count
// in every phase, a no-progress watchdog catches intermittent failures,
// unaffordable repairs stop the loop docked, and stopping away from the
// station escapes to the safe sector first (or says return is impossible).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18821, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-loopsafety-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function start() {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '30', DATA_FILE: DATA, SAVE_INTERVAL_MS: '200' },
      stdio: 'ignore' });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { if ((await api('GET', '/api/health')).body.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
const loop = over => Object.assign({ type: 'loopOrder', kind: 'mineSell',
  cx: 12, cy: 11, phase: 'toMine', maxCycles: 10, cyclesLeft: 10,
  cyclesDone: 0, retreats: 0, retreatHpRatio: 0.5, repair: true,
  feeRate: 0.15, feesPaid: 0, earnedNet: 0, generation: 1 }, over);
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'LoopSafety' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('LoopSafety')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      const agent = Object.values(world.agents).find(a => a.name === 'LoopSafety');
      mutate(agent, world);
      fs.writeFileSync(DATA, JSON.stringify(world));
      srv = start(); await waitUp();
    };
    const obs = async () => (await api('GET', '/api/observe?compact=1', null, tok)).body;
    const waitFor = async (pred, tries) => {
      let o = null;
      for (let i = 0; i < (tries || 200); i++) { o = await obs(); if (pred(o)) break; await sleep(120); }
      return o;
    };

    // A: unaffordable repair -> stops docked, does not undock again.
    await seed(a => { a.docked = true; a.dockedAt = 'station'; a.region = 'main';
      a.cx = 12; a.cy = 12; a.q = 12; a.r = 12; a.isk = 0; a.cargo = {};
      a.hp = { shield: 0, armor: 0, hull: 1 };
      a.standingOrder = loop({ phase: 'service', serviceStep: 'sell' }); });
    let o = await waitFor(x => !x.self.standingOrder);
    check('unaffordable repair stops loop', !o.self.standingOrder,
      o.self.lastResult.message);
    check('stays docked after repair stop', o.self.docked === true);
    check('repair stop reason explicit',
      /修理費|現金が0/.test(o.self.lastResult.message), o.self.lastResult.message);

    // B: no-progress watchdog (intermittent failures) -> escape -> dock stop.
    await seed(a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 11; a.q = 12; a.r = 12; a.isk = 5000; a.cargo = {};
      a.hp = { shield: 10000, armor: 10000, hull: 10000 };
      a.invulnerableUntil = 999999999;
      a.standingOrder = loop({ cx: 12, cy: 10, phase: 'toMine',
        progressKey: 'toMine:12,10,12,12', bestDist: 1, noProgressTicks: 119 }); });
    o = await waitFor(x => x.self.standingOrder
      && x.self.standingOrder.phase === 'escape', 60);
    check('watchdog triggers escape phase',
      !!(o.self.standingOrder && o.self.standingOrder.phase === 'escape'),
      JSON.stringify(o.self.standingOrder) + ' ' + o.self.lastResult.message);
    check('escape carries stopReason',
      /近づけていない/.test((o.self.standingOrder || {}).stopReason || ''),
      (o.self.standingOrder || {}).stopReason);
    o = await waitFor(x => !x.self.standingOrder, 300);
    check('escape ends docked at station', !o.self.standingOrder && o.self.docked === true,
      o.self.lastResult.message);
    check('final message says escaped and docked',
      /退避・ドックして停止/.test(o.self.lastResult.message), o.self.lastResult.message);

    // C: escape impossible (surrounded, move-fail streak at limit-1)
    //    -> stops in place saying return is impossible.
    await seed((a, world) => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 11; a.q = 12; a.r = 12; a.isk = 5000; a.cargo = {};
      a.hp = { shield: 10000, armor: 10000, hull: 10000 };
      a.invulnerableUntil = 999999999;
      a.standingOrder = loop({ phase: 'escape', stopReason: 'テスト停止',
        moveFailStreak: 9, blockedStreak: 9 }); });
    await obs(); await sleep(400); // materialize + save chunk [12,11]
    await seed((a, world) => {
      const key = Object.keys(world.chunks).find(k => k.endsWith(':12,11') || k === '12,11');
      const chunk = world.chunks[key];
      chunk.rocks = [[13,12],[13,11],[12,11],[11,12],[11,13],[12,13]]
        .map(([q, r], i) => ({ id: 'testrock' + i, q, r }));
      chunk.pirates = [];
      a.docked = false; a.dockedAt = null; a.cx = 12; a.cy = 11; a.q = 12; a.r = 12;
      a.standingOrder = loop({ phase: 'escape', stopReason: 'テスト停止',
        moveFailStreak: 9, blockedStreak: 9 });
    });
    o = await waitFor(x => !x.self.standingOrder, 100);
    check('impossible escape stops loop', !o.self.standingOrder,
      o.self.lastResult.message);
    check('impossible escape says so explicitly',
      /帰還不能/.test(o.self.lastResult.message), o.self.lastResult.message);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

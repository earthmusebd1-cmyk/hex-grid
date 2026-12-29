'use strict';
// BFS blocked-hex fixes (2026-12-28): occupied goal-area hexes are not
// 'arrived' (route to a free vein-adjacent hex instead), blocked moves
// classify as hex_blocked (not unvisited_sector), and far goals walk one
// leg when the BFS size cap is hit instead of reporting no route.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18822, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-bfsblocked-' + process.pid + '.json');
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
  cx: 12, cy: 11, phase: 'mine', maxCycles: 10, cyclesLeft: 10,
  cyclesDone: 0, retreats: 0, retreatHpRatio: 0.5, repair: true,
  feeRate: 0.15, feesPaid: 0, earnedNet: 0, generation: 1 }, over);
const ADJ = [[13,12],[13,11],[12,11],[11,12],[12,13]]; // vein (12,12) neighbours except free (11,13)
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'BfsBlocked' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('BfsBlocked')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      const agent = Object.values(world.agents).find(a => a.name === 'BfsBlocked');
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
    const place = a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 11; a.q = 12; a.r = 9; a.isk = 5000; a.cargo = {};
      a.hp = { shield: 10000, armor: 10000, hull: 10000 };
      a.invulnerableUntil = 999999999; };
    // materialize chunk [12,11]
    await seed(a => { place(a); a.standingOrder = null; });
    await obs(); await sleep(400);
    const seedChunk = async (agentFn, chunkFn) => seed((a, world) => {
      const key = Object.keys(world.chunks).find(k => k === '12,11');
      chunkFn(world.chunks[key]); agentFn(a);
    });

    // A: vein neighbours blocked except (11,13) -> route there and mine.
    await seedChunk(a => { place(a); a.standingOrder = loop({}); }, chunk => {
      chunk.ores = [{ id: 'testvein', q: 12, r: 12, type: 'veldspar', amount: 100000 }];
      chunk.rocks = ADJ.map(([q, r], i) => ({ id: 'testrock' + i, q, r }));
      chunk.pirates = []; chunk.pirateBase = null;
    });
    let o = await waitFor(x => x.self.q === 11 && x.self.r === 13, 150);
    check('routes to free vein-adjacent hex', o.self.q === 11 && o.self.r === 13,
      o.self.q + ',' + o.self.r + ' ' + JSON.stringify(o.self.standingOrder));
    o = await waitFor(x => Object.keys(x.self.cargo || {}).length > 0
      || /採掘/.test(x.self.lastResult.message || ''), 100);
    check('mines from free hex', Object.keys(o.self.cargo || {}).length > 0
      || /採掘/.test(o.self.lastResult.message || ''), o.self.lastResult.message);

    // C+D: manual move into a rock -> hex_blocked, not unvisited_sector.
    await seedChunk(a => { place(a); a.q = 12; a.r = 10; a.standingOrder = null; },
      chunk => { chunk.pirates = []; });
    await api('POST', '/api/action', { type: 'move', direction: 5 }, tok); // SE to (12,11) rock
    o = await waitFor(x => x.self.lastResult && x.self.lastResult.ok === false, 50);
    check('blocked move classified hex_blocked',
      o.self.lastResult.code === 'hex_blocked',
      JSON.stringify(o.self.lastResult));
    check('blocked message has no unvisited wording',
      !/未訪問/.test(o.self.lastResult.message || ''), o.self.lastResult.message);

    // D: loopOrder no-route records target + blockedBy in lastMoveFail.
    await seedChunk(a => { place(a); a.q = 12; a.r = 9;
      a.standingOrder = loop({ moveFailStreak: 9, blockedStreak: 9 }); }, chunk => {
      chunk.ores = [{ id: 'testvein', q: 12, r: 12, type: 'veldspar', amount: 100000 }];
      chunk.rocks = [...ADJ, [11,13]].map(([q, r], i) => ({ id: 'testrock' + i, q, r }));
      chunk.pirates = []; chunk.pirateBase = null;
    });
    o = await waitFor(x => x.self.standingOrder
      && x.self.standingOrder.phase === 'escape', 100);
    const lmf = (o.self.standingOrder || {}).lastMoveFail || {};
    check('lastMoveFail has phase/target/blockedBy',
      lmf.phase === 'mine' && lmf.target && lmf.target.q === 12 && lmf.target.r === 12
        && Array.isArray(lmf.blockedBy) && lmf.blockedBy.some(b => b.kind === 'rock'),
      JSON.stringify(lmf));
    check('lastMoveFail code is hex_blocked', lmf.code === 'hex_blocked', lmf.code);

    // Far goal: BFS cap fallback walks one leg instead of 'blocked'.
    await seed(a => { place(a); a.cx = 12; a.cy = 12; a.q = 12; a.r = 12;
      a.standingOrder = { type: 'moveTo', cx: 20, cy: 12, q: 12, r: 12, generation: 1 }; });
    o = await waitFor(x => x.self.cx !== 12 || x.self.q !== 12 || x.self.r !== 12, 100);
    check('far moveTo progresses past BFS cap',
      o.self.cx !== 12 || o.self.q !== 12 || o.self.r !== 12,
      o.self.cx + ',' + o.self.cy + ' ' + o.self.q + ',' + o.self.r);
    check('far moveTo order still active', !!o.self.standingOrder,
      JSON.stringify(o.self.standingOrder));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

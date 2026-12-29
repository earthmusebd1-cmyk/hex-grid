'use strict';
// goto coordinate one-shot order: one instruction moves to a hex and then
// mines a vein / attacks a pirate / arrives on an empty hex, with
// loopOrder-grade move-failure safety stops.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18831, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-goto-' + process.pid + '.json');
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
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'GotoTest' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('GotoTest')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      const agent = Object.values(world.agents).find(a => a.name === 'GotoTest');
      mutate(agent, world);
      fs.writeFileSync(DATA, JSON.stringify(world));
      srv = start(); await waitUp();
    };
    const obs = async () => (await api('GET', '/api/observe?compact=1', null, tok)).body;
    const waitFor = async (pred, tries) => {
      let o = null;
      for (let i = 0; i < (tries || 300); i++) { o = await obs(); if (pred(o)) break; await sleep(100); }
      return o;
    };
    const act = async a => { await api('POST', '/api/action', a, tok); await sleep(90); };
    // Park the agent in [12,11] and materialize that chunk so we can seed it.
    await seed(a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 11; a.q = 12; a.r = 12; a.cargo = {}; a.standingOrder = null;
      a.hp = { shield: 500, armor: 500, hull: 500 }; a.cap = 500; });
    let o = await obs(); await sleep(400);
    const planet = o.chunk.planet;
    const pick = cands => cands.find(([q, r]) => !(planet.q === q && planet.r === r));
    const clearChunk = world => {
      const key = Object.keys(world.chunks).find(k => k.endsWith(':12,11') || k === '12,11');
      const chunk = world.chunks[key];
      chunk.ores = []; chunk.pirates = []; chunk.rocks = []; chunk.wrecks = [];
      chunk.pirateBase = null; chunk.gasClouds = [];
      return chunk;
    };
    const park = a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 11; a.q = 12; a.r = 12; a.cargo = {}; a.standingOrder = null;
      a.hp = { shield: 500, armor: 500, hull: 500 }; a.cap = 500; };

    // A: ore vein coordinate -> travel, mine it dry, order clears.
    const [oq, orr] = pick([[15, 12], [15, 11], [9, 12], [12, 15]]);
    await seed((a, world) => { park(a); const c = clearChunk(world);
      c.ores = [{ id: 'ore-test-1', q: oq, r: orr, type: 'veldspar', amount: 10 }]; });
    await act({ type: 'goto', cx: 12, cy: 11, q: oq, r: orr });
    o = await obs();
    check('goto ore order armed with targetKind ore',
      !!(o.self.standingOrder && o.self.standingOrder.type === 'goto'
        && o.self.standingOrder.targetKind === 'ore'),
      JSON.stringify(o.self.standingOrder));
    o = await waitFor(x => !x.self.standingOrder);
    check('goto ore mined and cleared', !o.self.standingOrder
      && o.self.cargo > 0, o.self.lastResult.message + ' cargo=' + o.self.cargo);
    check('goto ore stop reason is depletion',
      /鉱脈枯渇/.test(o.self.lastResult.message), o.self.lastResult.message);

    // B: pirate coordinate -> close in, attack, kill, order clears.
    const [pq, pr] = pick([[16, 12], [16, 11], [8, 12], [12, 16]]);
    await seed((a, world) => { park(a); a.invulnerableUntil = 999999999;
      const c = clearChunk(world);
      c.pirates = [{ id: 'pir-test-1', q: pq, r: pr, hp: 20, maxHp: 20,
        dmg: 1, range: 2, respawnAt: 0 }]; });
    await act({ type: 'goto', cx: 12, cy: 11, q: pq, r: pr });
    o = await obs();
    check('goto pirate order armed with targetKind pirate',
      !!(o.self.standingOrder && o.self.standingOrder.targetKind === 'pirate'),
      JSON.stringify(o.self.standingOrder));
    o = await waitFor(x => !x.self.standingOrder);
    check('goto pirate killed and cleared', !o.self.standingOrder
      && o.self.kills >= 1, o.self.lastResult.message + ' kills=' + o.self.kills);

    // C: empty hex -> arrive exactly there, order clears.
    const [eq, er] = pick([[9, 9], [15, 15], [9, 15], [15, 9]]);
    await seed((a, world) => { park(a); clearChunk(world); });
    await act({ type: 'goto', cx: 12, cy: 11, q: eq, r: er });
    o = await waitFor(x => !x.self.standingOrder);
    check('goto empty hex arrived', !o.self.standingOrder
      && o.self.q === eq && o.self.r === er,
      o.self.lastResult.message + ' at ' + o.self.q + ',' + o.self.r);

    // D: surrounded by rocks -> 10 consecutive move failures stop the order.
    await seed((a, world) => { park(a); const c = clearChunk(world);
      c.rocks = [[13,12],[13,11],[12,11],[11,12],[11,13],[12,13]]
        .map(([q, r], i) => ({ id: 'testrock' + i, q, r })); });
    await act({ type: 'goto', cx: 12, cy: 11, q: eq, r: er });
    o = await waitFor(x => !x.self.standingOrder, 150);
    check('goto blocked safety-stops', !o.self.standingOrder,
      o.self.lastResult.message);
    check('goto blocked reason explicit',
      /移動が10回連続失敗/.test(o.self.lastResult.message), o.self.lastResult.message);
    check('goto final lastResult carries diagnostics',
      !!(o.self.lastResult.goto && o.self.lastResult.goto.moveFailStreak >= 10),
      JSON.stringify(o.self.lastResult.goto));

    // E: unknown field rejected, not silently ignored.
    const bad = await api('POST', '/api/action',
      { type: 'goto', cx: 12, cy: 11, q: 12, r: 12, bogusField: 1 }, tok);
    check('goto unknown field rejected 400', bad.status === 400,
      bad.status + ' ' + JSON.stringify(bad.body).slice(0, 160));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

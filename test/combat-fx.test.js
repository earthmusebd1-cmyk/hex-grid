'use strict';
// Spectator combat effects feed: /api/chunk carries combatFx entries
// (who shot whom, from/to hexes, damage, miss/killed) for the last few
// ticks so the spectator page can draw beams/flashes/explosions.
// Captain fire is side 'captain', pirate fire is side 'pirate'.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18796, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-combatfx-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'CombatFxTest' })).body;
    const tok = j.token;
    check('join token issued', !!tok);
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA)
        && fs.readFileSync(DATA, 'utf8').includes('CombatFxTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(130);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'CombatFxTest');
    agent.cx = 11; agent.cy = 12; agent.q = 12; agent.r = 12;
    agent.docked = false; agent.dockedAt = null; agent.cap = 999;
    agent.invulnerableUntil = 0;
    agent.visited = ['12,12', '11,12'];
    if (!world.chunks['11,12']) world.chunks['11,12'] = {
      cx: 11, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [],
      gasClouds: [], wrecks: [] };
    // one tough pirate in range (shoots back), one 1-HP pirate (dies)
    world.chunks['11,12'].pirates = [
      { id: 'pir-fx-1', q: 13, r: 12, hp: 500, maxHp: 500, dmg: 3, range: 3, respawnAt: 0 },
      { id: 'pir-fx-weak', q: 11, r: 12, hp: 1, maxHp: 50, dmg: 1, range: 3, respawnAt: 0 },
    ];
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();

    const chunkFx = async () =>
      (await api('GET', '/api/chunk?region=main&cx=11&cy=12')).body.combatFx || [];

    // captain attacks the tough pirate
    await api('POST', '/api/action', { type: 'attack', targetId: 'pir-fx-1' }, tok);
    await sleep(130);
    let fx = await chunkFx();
    const capShot = fx.find(f => f.side === 'captain' && f.to.q === 13 && f.to.r === 12);
    check('captain beam in combatFx', !!capShot && capShot.dmg > 0
      && capShot.from.q === 12 && capShot.from.r === 12 && !capShot.killed,
      JSON.stringify(fx));
    const pirShot = fx.find(f => f.side === 'pirate' && f.to.q === 12 && f.to.r === 12);
    check('pirate return fire in combatFx', !!pirShot && pirShot.dmg > 0,
      JSON.stringify(fx));

    // kill the weak pirate -> killed flag for the explosion
    await api('POST', '/api/action', { type: 'attack', targetId: 'pir-fx-weak' }, tok);
    await sleep(130);
    fx = await chunkFx();
    const kill = fx.find(f => f.side === 'captain' && f.killed);
    check('killing blow flagged killed', !!kill && kill.to.q === 11 && kill.to.r === 12,
      JSON.stringify(fx));

    // other sectors do not see this sector's effects
    const other = (await api('GET', '/api/chunk?region=main&cx=12&cy=12')).body;
    check('combatFx scoped to its sector',
      Array.isArray(other.combatFx)
      && !other.combatFx.some(f => f.cx === 11 && f.cy === 12),
      JSON.stringify(other.combatFx));

    // spectator page carries the effect renderer + new build tag
    const page = (await api('GET', '/')).text;
    check('spectator page has combat fx renderer + tag ui-20261229g',
      page.includes('drawCombatFx') && page.includes('ui-20261229g'));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

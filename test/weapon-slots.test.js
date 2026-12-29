'use strict';
// Weapon slots: weapons (railguns/missiles) take one dedicated weapon
// slot each and no puzzle-board cells / high slot. Caps per hull class;
// excess fit is rejected; pre-existing over-cap fittings shed the excess
// weapons to the hangar on load (strongest stay).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18841, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-weapon-slots-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'WeaponSlotTest' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('WeaponSlotTest')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      const agent = Object.values(world.agents).find(a => a.name === 'WeaponSlotTest');
      mutate(agent, world);
      fs.writeFileSync(DATA, JSON.stringify(world));
      srv = start(); await waitUp();
    };
    const obs = async () => (await api('GET', '/api/observe?compact=1', null, tok)).body;
    const act = async a => { await api('POST', '/api/action', a, tok); await sleep(120); };

    // Docked frigate, default fit (smallRailgun + miningModule + capRecharger),
    // two spare railguns in the hangar.
    await seed(a => {
      a.docked = true; a.dockedAt = 'station'; a.region = 'main';
      a.cx = 12; a.cy = 12; a.q = 12; a.r = 12; a.standingOrder = null;
      a.shipClass = 'frigate'; a.ownedShips = ['frigate'];
      a.fittings = { frigate: [
        { id: 'smallRailgun', active: false },
        { id: 'miningModule', active: false, x: 0, y: 0, rotation: 0 },
        { id: 'capRecharger', active: false, x: 2, y: 0, rotation: 0 },
      ] };
      a.hangar = { smallRailgun: 2 }; a.cargo = {};
    });
    let o = await obs();
    let fit = o.self.fitting;
    check('frigate weaponSlots 1/2 in observe',
      fit.weaponSlots && fit.weaponSlots.used === 1 && fit.weaponSlots.capacity === 2,
      JSON.stringify(fit.weaponSlots));
    check('weapon uses no board cells (mining 3 + cap 2 = 5)',
      fit.board.usedCells === 5, 'usedCells=' + fit.board.usedCells);
    check('weapon uses no high slot (only mining laser counts)',
      fit.slots.high.used === 1, JSON.stringify(fit.slots));
    check('weapon module flagged, no cells',
      fit.modules[0].weapon === true && !fit.modules[0].cells);
    const cellsBefore = fit.board.usedCells;

    // Fit a second weapon: within cap, board unchanged.
    await act({ type: 'fitModule', moduleId: 'smallRailgun' });
    o = await obs(); fit = o.self.fitting;
    check('second weapon fits within cap (2/2)',
      o.self.lastResult.ok && fit.weaponSlots.used === 2,
      JSON.stringify(o.self.lastResult));
    check('board cells unchanged after fitting weapon',
      fit.board.usedCells === cellsBefore, 'usedCells=' + fit.board.usedCells);

    // Third weapon: over cap, rejected with code + cap in message.
    await act({ type: 'fitModule', moduleId: 'smallRailgun' });
    o = await obs(); fit = o.self.fitting;
    check('third weapon rejected weapon_slot_full',
      !o.self.lastResult.ok && o.self.lastResult.code === 'weapon_slot_full'
        && /2\/2/.test(o.self.lastResult.message),
      JSON.stringify(o.self.lastResult));
    check('still 2 weapons fitted, spare stays in hangar',
      fit.weaponSlots.used === 2 && o.self.hangar.smallRailgun === 1);

    // Migration: old save with 3 weapons (with board coords) on a frigate.
    // Strongest (mediumRailgun) + one small stay; excess small -> hangar.
    await seed(a => {
      a.docked = true; a.dockedAt = 'station'; a.standingOrder = null;
      a.fittings = { frigate: [
        { id: 'smallRailgun', active: false, x: 0, y: 0, rotation: 0 },
        { id: 'mediumRailgun', active: false, x: 0, y: 1, rotation: 0 },
        { id: 'smallRailgun', active: false, x: 0, y: 2, rotation: 0 },
        { id: 'miningModule', active: false, x: 3, y: 0, rotation: 0 },
      ] };
      a.hangar = {}; a.cargo = {};
    });
    o = await obs(); fit = o.self.fitting;
    const weaponIds = fit.modules.filter(m => m.weapon).map(m => m.id).sort();
    check('migration sheds excess weapon (2/2 remain)',
      fit.weaponSlots.used === 2 && fit.weaponSlots.capacity === 2,
      JSON.stringify(fit.weaponSlots));
    check('strongest weapons stay fitted',
      weaponIds.join(',') === 'mediumRailgun,smallRailgun', weaponIds.join(','));
    check('shed weapon returned to hangar, not lost',
      o.self.hangar.smallRailgun === 1, JSON.stringify(o.self.hangar));
    check('migration reported in lastResult',
      o.self.lastResult && o.self.lastResult.code === 'weapon_slot_migration',
      JSON.stringify(o.self.lastResult));
    check('migrated weapons have no board cells',
      fit.modules.filter(m => m.weapon).every(m => !m.cells)
        && fit.board.usedCells === 3,
      'usedCells=' + fit.board.usedCells);

    // Ship catalog exposes caps for every class.
    const state = (await api('GET', '/api/state')).body;
    const caps = Object.fromEntries((state.shipCatalog || [])
      .map(s => [s.shipClass, s.weaponSlots]));
    check('shipCatalog weapon caps frigate2/destroyer3/cruiser4/mining2/battleship5',
      caps.frigate === 2 && caps.destroyer === 3 && caps.cruiser === 4
        && caps.mining === 2 && caps.battleship === 5,
      JSON.stringify(caps));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

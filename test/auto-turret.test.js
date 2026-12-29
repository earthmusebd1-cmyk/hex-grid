'use strict';
// Auto turret module: board + high slot (no weapon slot), always-on while
// fitted. It has no gun of its own — the fitted weapons fire automatically
// every tick at the nearest pirate in weapon range, in parallel with other
// work (mining here), for the fitted weapons' total damage at the normal
// attack capacitor cost. No weapon fitted = never fires; no turret = no
// auto fire. Never targets other captains, holds fire out of range. Kills
// pay bounty and appear in combatFx like manual attacks.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18842, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-auto-turret-' + process.pid + '.json');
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
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '200' },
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
    const tok = (await api('POST', '/api/join', { name: 'TurretTest' })).body.token;
    const tok2 = (await api('POST', '/api/join', { name: 'TurretBystander' })).body.token;
    check('join tokens issued', !!tok && !!tok2);
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('TurretBystander')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      mutate(world);
      fs.writeFileSync(DATA, JSON.stringify(world));
      srv = start(); await waitUp();
    };
    const byName = (w, n) => Object.values(w.agents).find(a => a.name === n);

    // Phase A: docked at station, buy + fit from the shop.
    await seed(w => {
      const a = byName(w, 'TurretTest');
      a.docked = true; a.dockedAt = 'station'; a.region = 'main';
      a.cx = 12; a.cy = 12; a.q = 12; a.r = 12; a.standingOrder = null;
      a.shipClass = 'frigate'; a.ownedShips = ['frigate'];
      a.fittings = { frigate: [] }; a.hangar = {}; a.cargo = {}; a.isk = 10000;
    });
    let o = (await api('GET', '/api/observe', null, tok)).body;
    const cat = (o.fittingCatalog || []).find(m => m.id === 'autoTurret');
    check('autoTurret in catalog, shop-available, not a weapon',
      !!cat && cat.shopAvailable === true && cat.weapon === false && cat.price === 1800,
      JSON.stringify(cat && { price: cat.price, weapon: cat.weapon, shop: cat.shopAvailable }));
    await api('POST', '/api/action',
      { type: 'buyModule', itemType: 'autoTurret', fit: true }, tok);
    await sleep(200);
    o = (await api('GET', '/api/observe?compact=1', null, tok)).body;
    const fit = o.self.fitting;
    const turret = fit.modules.find(m => m.id === 'autoTurret');
    check('fitted: board cells used (3), high slot used, weapon slot untouched',
      !!turret && turret.cells && turret.cells.length === 3
      && fit.board.usedCells === 3 && fit.slots.high.used === 1
      && fit.weaponSlots.used === 0,
      JSON.stringify({ cells: turret && turret.cells, used: fit.board.usedCells,
        high: fit.slots.high, weaponSlots: fit.weaponSlots }));
    check('turret alone (no weapon): autoTurretDmg 0 / cap cost 0',
      o.self.shipStats.autoTurretDmg === 0 && o.self.shipStats.autoTurretCapCost === 0,
      JSON.stringify({ d: o.self.shipStats.autoTurretDmg, c: o.self.shipStats.autoTurretCapCost }));

    // Phase B: mining next to a vein while a pirate sits in weapon range.
    // The fitted small railgun (weapon slot, +5 dmg) must auto-fire in
    // parallel and shoot it down; a far pirate and a bystander captain in
    // the same sector must not be touched.
    await seed(w => {
      const a = byName(w, 'TurretTest');
      a.cx = 11; a.cy = 12; a.q = 12; a.r = 12;
      a.docked = false; a.dockedAt = null; a.cap = 999;
      a.invulnerableUntil = 0; a.visited = ['12,12', '11,12'];
      a.fittings = { frigate: [
        { id: 'autoTurret', active: false, x: 0, y: 0, rotation: 0 },
        { id: 'miningModule', active: false, x: 2, y: 0, rotation: 0 },
        { id: 'smallRailgun', active: false },
      ] };
      const b = byName(w, 'TurretBystander');
      b.cx = 11; b.cy = 12; b.q = 10; b.r = 12;
      b.docked = false; b.dockedAt = null; b.invulnerableUntil = 0;
      b.hp = { shield: 60, armor: 50, hull: 50 };
      if (!w.chunks['11,12']) w.chunks['11,12'] = {
        cx: 11, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [],
        gasClouds: [], wrecks: [] };
      const c = w.chunks['11,12'];
      c.ores = [{ id: 'ore-turret-1', q: 13, r: 12, type: 'veldspar', amount: 500 }];
      c.pirates = [
        { id: 'pir-turret-near', q: 14, r: 12, hp: 12, maxHp: 50, dmg: 1, range: 3, respawnAt: 0 },
        { id: 'pir-turret-far', q: 20, r: 12, hp: 500, maxHp: 500, dmg: 1, range: 3, respawnAt: 0 },
      ];
      c.rocks = []; c.wrecks = [];
    });
    o = (await api('GET', '/api/observe?compact=1', null, tok)).body;
    check('shipStats autoTurretDmg = weapon total 5 / cap cost = attackCapCost',
      o.self.shipStats.autoTurretDmg === 5
      && o.self.shipStats.autoTurretCapCost === o.self.shipStats.attackCapCost
      && o.self.shipStats.attackCapCost > 0,
      JSON.stringify({ d: o.self.shipStats.autoTurretDmg,
        c: o.self.shipStats.autoTurretCapCost, atk: o.self.shipStats.attackCapCost }));
    const iskBefore = o.self.isk;
    // mine every tick for ~0.6s; turret fires in parallel without orders.
    // combatFx only keeps the last few ticks, so collect it as we go.
    const fxBySeq = new Map();
    for (let i = 0; i < 6; i++) {
      await api('POST', '/api/action', { type: 'mine' }, tok);
      await sleep(90);
      const c = (await api('GET', '/api/chunk?region=main&cx=11&cy=12')).body;
      for (const f of c.combatFx || []) fxBySeq.set(f.seq, f);
    }
    const chunk = (await api('GET', '/api/chunk?region=main&cx=11&cy=12')).body;
    for (const f of chunk.combatFx || []) fxBySeq.set(f.seq, f);
    const fx = [...fxBySeq.values()];
    const turretShots = fx.filter(f => f.side === 'captain' && f.dmg === 5
      && f.from.q === 12 && f.from.r === 12 && f.to.q === 14 && f.to.r === 12);
    check('fitted weapon auto-fired in parallel with mining (combatFx, 5 dmg)',
      turretShots.length >= 1, JSON.stringify(fx));
    check('killing blow flagged killed', turretShots.some(f => f.killed),
      JSON.stringify(turretShots));
    const far = (chunk.pirates || []).find(p => p.id === 'pir-turret-far');
    check('out-of-range pirate untouched', !!far && far.hp === 500,
      JSON.stringify(far));
    const ore = (chunk.ores || []).find(x => x.id === 'ore-turret-1');
    check('mining progressed at the same time', !!ore && ore.amount < 500,
      'amount=' + (ore && ore.amount));
    o = (await api('GET', '/api/observe?compact=1', null, tok)).body;
    check('bounty paid + kill counted like a manual attack',
      o.self.isk > iskBefore && (o.self.kills || 0) >= 1,
      'isk ' + iskBefore + ' -> ' + o.self.isk + ' kills=' + o.self.kills);
    const state = (await api('GET', '/api/state')).body;
    const bystander = (state.agents || []).find(a => a.name === 'TurretBystander');
    check('bystander captain never targeted',
      !!bystander && bystander.hp.shield === 60 && bystander.hp.armor === 50
      && bystander.hp.hull === 50
      && !fx.some(f => f.side === 'captain' && f.to.q === 10 && f.to.r === 12),
      JSON.stringify(bystander && bystander.hp));

    // Phase C: turret fitted but NO weapon — must never fire.
    // Phase D: weapon fitted but NO turret — must not auto-fire.
    for (const [label, fittings] of [
      ['turret without weapon never fires', [
        { id: 'autoTurret', active: false, x: 0, y: 0, rotation: 0 },
        { id: 'miningModule', active: false, x: 2, y: 0, rotation: 0 } ]],
      ['weapon without turret does not auto-fire', [
        { id: 'miningModule', active: false, x: 0, y: 0, rotation: 0 },
        { id: 'smallRailgun', active: false } ]],
    ]) {
      await seed(w => {
        const a = byName(w, 'TurretTest');
        a.cx = 11; a.cy = 12; a.q = 12; a.r = 12;
        a.docked = false; a.dockedAt = null; a.cap = 999;
        a.invulnerableUntil = 0; a.fittings = { frigate: fittings };
        const c = w.chunks['11,12'];
        c.ores = [{ id: 'ore-turret-1', q: 13, r: 12, type: 'veldspar', amount: 500 }];
        c.pirates = [
          { id: 'pir-turret-near', q: 14, r: 12, hp: 50, maxHp: 50, dmg: 1, range: 3, respawnAt: 0 },
        ];
        c.rocks = []; c.wrecks = [];
      });
      const fxC = new Map();
      for (let i = 0; i < 5; i++) {
        await api('POST', '/api/action', { type: 'mine' }, tok);
        await sleep(90);
        const c = (await api('GET', '/api/chunk?region=main&cx=11&cy=12')).body;
        for (const f of c.combatFx || []) fxC.set(f.seq, f);
      }
      const chunkC = (await api('GET', '/api/chunk?region=main&cx=11&cy=12')).body;
      const near = (chunkC.pirates || []).find(p => p.id === 'pir-turret-near');
      check(label,
        !!near && near.hp === 50
        && ![...fxC.values()].some(f => f.side === 'captain'
          && f.from.q === 12 && f.from.r === 12),
        JSON.stringify({ hp: near && near.hp, fx: [...fxC.values()] }));
    }

    const page = (await api('GET', '/')).text;
    check('spectator page has build tag ui-20261229g',
      page.includes('ui-20261229g'));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

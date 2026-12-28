'use strict';
/* Automated test: boots the server on a test port with a fast tick, joins two
 * agents, moves/mines/sells, checks shared ore depletion, invalid actions,
 * auth, and persistence across restart. Run: npm test */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18787;
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-test-' + process.pid + '.json');
const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
const dist = (a, b) => (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.q - b.q + a.r - b.r)) / 2;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
function startServer() {
  const proc = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40', DATA_FILE: DATA, SKILL_TIME_SCALE: '600', MFG_TIME_SCALE: '6', SOV_TIME_SCALE: '600' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write('[server] ' + d));
  return proc;
}
async function api(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await api('GET', '/api/health'); if (r.data.ok) return r.data; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
async function actAndWait(token, action) {
  const before = (await api('GET', '/api/observe', null, token)).data;
  const r = await api('POST', '/api/action', action, token);
  if (r.status !== 202) return { queued: false, status: r.status, data: r.data, obs: before };
  for (let i = 0; i < 200; i++) {
    await sleep(20);
    const obs = (await api('GET', '/api/observe', null, token)).data;
    if (obs.self.lastResult && obs.self.lastResult.tick >= r.data.executesAtTick) return { queued: true, obs };
  }
  throw new Error('tick did not advance');
}
function fittingLegal(fit) { // placements in bounds, no overlap, slots ok
  if (!fit || !fit.board) return false;
  const seen = new Set();
  for (const m of fit.modules) {
    if (!Array.isArray(m.cells) || m.cells.length !== m.area) return false;
    for (const [x, y] of m.cells) {
      if (x < 0 || y < 0 || x >= fit.board.w || y >= fit.board.h) return false;
      const k = x + ',' + y;
      if (seen.has(k)) return false;
      seen.add(k);
    }
  }
  return seen.size === fit.board.usedCells
    && ['high', 'mid', 'low', 'rig'].every(slot => fit.slots[slot].used <= fit.slots[slot].capacity);
}
function stepToward(self, chunk, target) {
  let best = null, bestScore = Infinity;
  for (let dir = 0; dir < 6; dir++) {
    const nq = self.q + DIRS[dir][0], nr = self.r + DIRS[dir][1];
    if (Math.max(Math.abs(nq - 12), Math.abs(nr - 12), Math.abs(nq + nr - 24)) > 12) continue; // hex sector
    if ([...chunk.ores, ...chunk.pirates, ...chunk.rocks,
      ...(chunk.planet ? [chunk.planet] : []),
      ...(chunk.pirateBase ? [chunk.pirateBase] : [])]
      .some(e => e.q === nq && e.r === nr)) continue;
    const score = dist({ q: nq, r: nr }, target);
    if (score < bestScore) { bestScore = score; best = dir; }
  }
  return best;
}

async function migrationTest() {
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  fs.writeFileSync(DATA, JSON.stringify({ version: 1, tick: 42, chunks, agents: {}, market, events: [], nextId: 1 }));
  const server = startServer();
  try {
    await waitHealth();
    const st = (await api('GET', '/api/state')).data;
    check('v1 world.json migrates (marketBook/fleets/orders present)',
      !!st.marketBook && Array.isArray(st.fleets) && Array.isArray(st.orders) && Array.isArray(st.contracts) && st.tick >= 42,
      'tick ' + st.tick);
    check('v1->v5 migration: corps/wars/territories/structures present',
      Array.isArray(st.corps) && Array.isArray(st.wars) && Array.isArray(st.territories)
      && Array.isArray(st.structures) && st.chunks.every(c => 'sovereignty' in c)
      && Array.isArray(st.commissions) && Array.isArray(st.sos));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function skillMigrationTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const seedAgent = {
    id: 'agent-99', name: 'SeedVeteran', isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update('seed-token').digest('hex'),
    isk: 100000, shipClass: 'cruiser', ownedShips: ['frigate', 'cruiser'],
    hp: { shield: 150, armor: 130, hull: 110 }, cap: 230,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  };
  fs.writeFileSync(DATA, JSON.stringify({ version: 2, tick: 100, chunks, agents: { 'agent-99': seedAgent },
    market, events: [], nextId: 100, orders: [], trades: [], contracts: [], fleets: {}, chats: [],
    nextOrderId: 1, nextContractId: 1, nextFleetId: 1 }));
  const server = startServer();
  try {
    await waitHealth();
    const t = 'seed-token';
    let obs = (await api('GET', '/api/observe', null, t)).data;
    const cat = Object.fromEntries(obs.skills.catalog.map(k => [k.id, k]));
    check('v2->v3 migration: skill catalog in observe', obs.skills.catalog.length >= 20 && !!cat.mining && !!cat.battleshipPiloting);
    check('grandfather: cruiser owner granted piloting chain',
      cat.cruiserPiloting.level >= 1 && cat.destroyerPiloting.level >= 3 && cat.spaceshipCommand.level >= 2
      && cat.cruiserPiloting.injected && !cat.battleshipPiloting.injected,
      'cruiser Lv' + cat.cruiserPiloting.level + ' destroyer Lv' + cat.destroyerPiloting.level);
    check('basic skills pre-injected', ['mining', 'gunnery', 'trade', 'spaceshipCommand', 'navigation', 'engineering']
      .every(id => cat[id].injected));
    let r = await actAndWait(t, { type: 'buyShip', shipClass: 'mining' });
    check('ship purchase blocked without piloting skill (CR sufficient)',
      r.obs.self.lastResult.ok === false && r.obs.self.lastResult.message.includes('採掘艦操縦'),
      r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'buySkillBook', skillId: 'battleshipPiloting' });
    check('skill book purchase injects skill', r.obs.self.lastResult.ok
      && r.obs.skills.catalog.find(k => k.id === 'battleshipPiloting').injected
      && Math.abs(r.obs.self.isk - (100000 - 12000)) < 0.01, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'setSkillQueue', queue: [{ skillId: 'battleshipPiloting', targetLevel: 1 }] });
    check('queue skips when prerequisite unmet', r.obs.skills.queue.length === 0
      && r.obs.self.lastResult.message.includes('巡洋艦操縦'), r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'setSkillQueue', queue: [
      { skillId: 'cruiserPiloting', targetLevel: 4 }, { skillId: 'battleshipPiloting', targetLevel: 1 }] });
    check('queue with prerequisite satisfied inside queue accepted',
      r.obs.self.lastResult.ok && r.obs.skills.queue.length === 2, r.obs.self.lastResult.message);
    await sleep(5000); // offline: no observe/action calls; training must advance server-side
    obs = (await api('GET', '/api/observe', null, t)).data;
    const cat2 = Object.fromEntries(obs.skills.catalog.map(k => [k.id, k]));
    check('training advances offline to battleship piloting',
      cat2.cruiserPiloting.level === 4 && cat2.battleshipPiloting.level === 1 && obs.skills.queue.length === 0,
      'cruiser Lv' + cat2.cruiserPiloting.level + ' battleship Lv' + cat2.battleshipPiloting.level
      + ' SP ' + obs.skills.totalSkillPoints);
    r = await actAndWait(t, { type: 'buyShip', shipClass: 'battleship' });
    check('ship purchase allowed with piloting skill', r.obs.self.lastResult.ok
      && r.obs.self.ownedShips.includes('battleship'), r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'switchShip', shipClass: 'battleship' });
    check('board battleship with skill', r.obs.self.lastResult.ok && r.obs.self.shipClass === 'battleship',
      r.obs.self.lastResult.message);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}


async function manufacturingTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [] };
  // pirates/wrecks live in the adjacent sector (5,4 -> [13,12]): the
  // station sector is pirate-free and would evict them on load
  chunks['5,4'] = { cx: 5, cy: 4, type: 'ベルト', ores: [], rocks: [],
    pirates: [
      { id: 'pir-test', q: 5, r: 6, hp: 1, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
      { id: 'pir-test2', q: 4, r: 6, hp: 50000, maxHp: 50000, dmg: 1, range: 2, respawnAt: 0 },
    ],
    wrecks: [{ id: 'wreck-seed', q: 6, r: 5, tier: 2, source: 'field', ownerName: null,
      killerName: null, salvageLeft: 3, loot: {}, createdTick: 0, expiresTick: 0 }] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const baseAgent = (id, name, token) => ({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 200000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 5, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4', '5,4'], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  });
  const maker = baseAgent('agent-90', 'SeedMaker', 'maker-token');
  maker.docked = false;
  maker.skills = { refining: 5, engineering: 3, industry: 3, destroyerPiloting: 1,
    spaceshipCommand: 2, salvage: 5, navigation: 2, mining: 2 };
  maker.injectedSkills.push('refining', 'industry', 'destroyerPiloting', 'salvage');
  maker.upgrades.cargo = 1; // room for wreck loot + components (RNG yields vary)
  maker.hangar = { veldspar: 200, tritanium: 5000, pyerite: 1000, mexallon: 200,
    damagedCircuit: 20, armorPlate: 20, propulsionPart: 10, megacyte: 10 };
  const refiner = baseAgent('agent-91', 'SeedRefiner', 'refiner-token');
  refiner.isk = 20000; refiner.hangar = { veldspar: 100 };
  const victim = baseAgent('agent-92', 'SeedVictim', 'victim-token');
  victim.docked = false; victim.q = 6; victim.r = 5;
  victim.hp = { shield: 0, armor: 0, hull: 5 }; victim.cargo = { veldspar: 40 };
  // v3 world: orders/contracts still use oreType, no jobs/blueprints/wrecks on most chunks
  fs.writeFileSync(DATA, JSON.stringify({ version: 3, tick: 500, chunks,
    agents: { 'agent-90': maker, 'agent-91': refiner, 'agent-92': victim },
    market, events: [], nextId: 100,
    orders: [{ id: 'order-1', agentId: 'agent-90', side: 'sell', oreType: 'veldspar', price: 999,
      qtyTotal: 10, qtyRemaining: 10, escrowIsk: 0, status: 'open', createdTick: 1, expiresTick: 999999 }],
    trades: [],
    contracts: [{ id: 'contract-1', kind: 'exchange', status: 'open', creatorId: 'agent-90',
      acceptorId: null, oreType: 'veldspar', volume: 5, price: 999999, reward: 0, collateral: 0,
      offerIsk: 0, escrowIsk: 0, escrowOre: 5, createdTick: 1, deadlineTick: 999999 }],
    fleets: {}, chats: [], nextOrderId: 2, nextContractId: 2, nextFleetId: 1 }));
  let server = startServer();
  try {
    await waitHealth();
    const t = 'maker-token', tR = 'refiner-token';
    let obs = (await api('GET', '/api/observe', null, t)).data;
    check('v3->v4 migration: items/blueprints/jobs/wrecks in observe',
      !!obs.items.tritanium && !!obs.items.damagedCircuit && !!obs.items['ship:destroyer']
      && Array.isArray(obs.blueprints) && obs.blueprints.length >= 10
      && obs.jobs.slots === 1 && obs.chunk.wrecks.some(w => w.id === 'wreck-seed')
      && obs.orders.mine[0].itemType === 'veldspar'
      && obs.contracts.mine[0].itemType === 'veldspar',
      'blueprints ' + obs.blueprints.length + ' wrecks ' + obs.chunk.wrecks.length);
    const st0 = (await api('GET', '/api/state')).data;
    check('field wrecks seeded into migrated chunks', st0.chunks.some(c => c.wrecks > 0)
      && Array.isArray(st0.jobs) && !!st0.items.megacyte);

    // pirate death leaves a wreck; agent death leaves a wreck with loot
    let r = await actAndWait(t, { type: 'attack', targetId: 'pir-test' });
    check('pirate kill leaves wreck', r.obs.self.lastResult.ok
      && r.obs.chunk.wrecks.some(w => w.source === 'pirate' && w.killerName === 'SeedMaker'),
      r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'attack', targetId: 'agent-92' });
    const agentWreck = r.obs.chunk.wrecks.find(w => w.source === 'agent');
    check('agent death leaves wreck with loot', !!agentWreck
      && agentWreck.ownerName === 'SeedVictim' && (agentWreck.loot.veldspar || 0) === 20,
      JSON.stringify(agentWreck));
    // salvage the agent wreck: loot recovered into cargo
    r = await actAndWait(t, { type: 'salvage', wreckId: agentWreck.id });
    check('salvage recovers loot', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.veldspar || 0) >= 20, r.obs.self.lastResult.message);
    // salvage the seeded field wreck until components come out / it depletes
    let components = 0;
    for (let i = 0; i < 8; i++) {
      r = await actAndWait(t, { type: 'salvage', wreckId: 'wreck-seed' });
      components = ['damagedCircuit', 'armorPlate', 'propulsionPart', 'rareComponent']
        .reduce((s2, id) => s2 + (r.obs.self.cargoDetail[id] || 0), 0);
      if (components > 0 && !r.obs.chunk.wrecks.some(w => w.id === 'wreck-seed')) break;
      if (!r.obs.chunk.wrecks.some(w => w.id === 'wreck-seed')) break;
    }
    check('salvage yields components and depletes wreck', components > 0
      && !r.obs.chunk.wrecks.some(w => w.id === 'wreck-seed'),
      'components ' + components + ' last: ' + r.obs.self.lastResult.message);

    await actAndWait(t, { type: 'warp', cx: 12, cy: 12 });
    for (let i = 0; i < 8; i++) {
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (obs.self.q === 12 && obs.self.r === 12) break;
      const dir = stepToward(obs.self, obs.chunk, { q: 12, r: 12 });
      await actAndWait(t, dir === null ? { type: 'wait' } : { type: 'move', direction: dir });
    }
    r = await actAndWait(t, { type: 'dock' });
    check('dock for industry tests', r.obs.self.docked === true, r.obs.self.lastResult.message);
    // refining: refining Lv5 -> 75% yield; Lv0 -> 50%
    const trit0 = r.obs.self.hangar.tritanium, isk0 = r.obs.self.isk;
    r = await actAndWait(t, { type: 'refine', oreType: 'veldspar', qty: 100 });
    check('refining is a timed job (ore+fee consumed, minerals not yet)',
      r.obs.self.lastResult.ok && r.obs.jobs.refineRunning === 1
      && r.obs.jobs.mine[0].kind === 'refining' && r.obs.jobs.mine[0].remainingTicks > 0
      && r.obs.self.hangar.tritanium === trit0
      && r.obs.self.hangar.veldspar === 100 && Math.abs(r.obs.self.isk - (isk0 - 16)) < 0.01,
      r.obs.self.lastResult.message);
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (!obs.jobs.refineRunning) break;
    }
    check('refining yield with skill (75%: 1600*0.75=1200 trit, fee 16)',
      obs.self.hangar.tritanium === trit0 + 1200, JSON.stringify(obs.self.hangar));
    r = await actAndWait(tR, { type: 'refine', oreType: 'veldspar', qty: 100 });
    const refineJobId = r.obs.jobs.mine[0] && r.obs.jobs.mine[0].id;
    r = await actAndWait(tR, { type: 'cancelRefining', jobId: refineJobId });
    check('cancel refining refunds unprocessed ore share (fee kept)',
      r.obs.self.lastResult.ok && r.obs.jobs.refineRunning === 0
      && (r.obs.self.hangar.veldspar || 0) > 50 && (r.obs.self.hangar.veldspar || 0) < 100
      && !(r.obs.self.hangar.tritanium > 0), r.obs.self.lastResult.message
      + ' veldspar ' + r.obs.self.hangar.veldspar);
    // re-refine the refunded ore to check base yield on completion
    const refunded = Math.floor(r.obs.self.hangar.veldspar);
    r = await actAndWait(tR, { type: 'refine', oreType: 'veldspar', qty: refunded });
    for (let i = 0; i < 80; i++) {
      await sleep(100);
      obs = (await api('GET', '/api/observe', null, tR)).data;
      if (!obs.jobs.refineRunning) break;
    }
    check('refining base yield (50%)', obs.self.hangar.tritanium ===
      Math.floor(1600 * refunded / 100 * 0.5), JSON.stringify(obs.self.hangar));

    // blueprint + manufacturing lifecycle + slot limit + cancel refund
    r = await actAndWait(t, { type: 'buyBlueprint', blueprintId: 'bpWeaponModule' });
    check('buy blueprint', r.obs.self.lastResult.ok && r.obs.self.blueprints.includes('bpWeaponModule'),
      r.obs.self.lastResult.message);
    obs = (await api('GET', '/api/observe', null, t)).data;
    const mat0 = { trit: obs.self.hangar.tritanium, pyr: obs.self.hangar.pyerite,
      circ: obs.self.hangar.damagedCircuit, isk: obs.self.isk };
    r = await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpWeaponModule', runs: 1 });
    check('manufacturing consumes materials + fee exactly',
      r.obs.self.lastResult.ok && r.obs.jobs.running === 1
      && r.obs.self.hangar.tritanium === mat0.trit - 120
      && r.obs.self.hangar.pyerite === mat0.pyr - 40
      && r.obs.self.hangar.damagedCircuit === mat0.circ - 2
      && Math.abs(r.obs.self.isk - (mat0.isk - 28)) < 0.01, r.obs.self.lastResult.message);
    const jobId = r.obs.jobs.mine[0].id;
    r = await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpWeaponModule', runs: 1 });
    check('manufacturing slot limit enforced', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('枠'), r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'cancelManufacturing', jobId });
    check('cancel manufacturing refunds materials (fee kept)',
      r.obs.self.lastResult.ok && r.obs.jobs.running === 0
      && r.obs.self.hangar.tritanium === mat0.trit
      && Math.abs(r.obs.self.isk - (mat0.isk - 28)) < 0.01, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpWeaponModule', runs: 1 });
    await sleep(3000); // weapon module 300 ticks, MFG_TIME_SCALE=6, industry Lv3: 35 ticks at 40ms
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('manufacturing job delivers product to hangar',
      obs.jobs.running === 0 && (obs.self.hangar.weaponModule || 0) === 1,
      JSON.stringify(obs.self.hangar));
    const dmgBeforeFit = r.obs.self.shipStats.dmg;
    r = await actAndWait(t, { type: 'installModule', itemType: 'weaponModule' });
    check('install manufactured module (fitting, damage up)', r.obs.self.lastResult.ok
      && r.obs.self.fitting.modules.some(m => m.id === 'weaponModule')
      && r.obs.self.shipStats.dmg > dmgBeforeFit && !(r.obs.self.hangar.weaponModule > 0),
      r.obs.self.lastResult.message + ' dmg ' + dmgBeforeFit + '->' + r.obs.self.shipStats.dmg);

    // market trade of minerals (megacyte: no NPC interference)
    obs = (await api('GET', '/api/observe', null, t)).data;
    const iskA = obs.self.isk;
    r = await actAndWait(t, { type: 'placeOrder', side: 'sell', itemType: 'megacyte', price: 800, qty: 2 });
    check('sell order for mineral placed', r.obs.self.lastResult.ok
      && r.obs.orders.mine.some(o => o.itemType === 'megacyte'), r.obs.self.lastResult.message);
    const obsR = (await api('GET', '/api/observe', null, tR)).data;
    const iskR = obsR.self.isk;
    r = await actAndWait(tR, { type: 'placeOrder', side: 'buy', itemType: 'megacyte', price: 900, qty: 2 });
    check('mineral market fill into buyer hangar', r.obs.self.lastResult.ok
      && (r.obs.self.hangar.megacyte || 0) === 2
      && Math.abs(r.obs.self.isk - (iskR - 1618)) < 0.01, iskR + ' -> ' + r.obs.self.isk);
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('mineral seller proceeds (fee 16 + tax 2% + wealth surcharge 6%)',
      Math.abs(obs.self.isk - (iskA - 16 + 1472)) < 0.01, iskA + ' -> ' + obs.self.isk);

    // manufactured ship: build destroyer hull, board it
    r = await actAndWait(t, { type: 'buyBlueprint', blueprintId: 'bpDestroyer' });
    check('buy ship blueprint', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpDestroyer', runs: 1 });
    check('ship manufacturing started', r.obs.self.lastResult.ok && r.obs.jobs.running === 1,
      r.obs.self.lastResult.message);
    for (let i = 0; i < 200; i++) { // destroyer: 2700*0.7/6 = 315 ticks at 40ms
      await sleep(100);
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (!obs.jobs.running) break;
    }
    check('manufactured hull delivered to hangar', (obs.self.hangar['ship:destroyer'] || 0) === 1,
      JSON.stringify(obs.self.hangar));
    r = await actAndWait(t, { type: 'boardShip', shipClass: 'destroyer' });
    check('board manufactured ship', r.obs.self.lastResult.ok
      && r.obs.self.shipClass === 'destroyer' && !(r.obs.self.hangar['ship:destroyer'] > 0),
      r.obs.self.lastResult.message);

    // ammunition: manufacture, load, fire (+25% damage, 1 round consumed)
    await actAndWait(t, { type: 'buyBlueprint', blueprintId: 'bpAmmo' });
    await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpAmmo', runs: 1 });
    await sleep(2000); // ammo 180*0.7/6 = 21 ticks at 40ms
    r = await actAndWait(t, { type: 'loadHangar', itemType: 'ammo', qty: 10 });
    check('load manufactured ammo', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.ammo || 0) === 10, r.obs.self.lastResult.message);
    await actAndWait(t, { type: 'undock' });
    await actAndWait(t, { type: 'warp', cx: 13, cy: 12 }); // pir-test2 sector
    for (let i = 0; i < 16; i++) { // pirate may have chased an NPC away
      obs = (await api('GET', '/api/observe', null, t)).data;
      const pir = obs.chunk.pirates.find(x => x.id === 'pir-test2');
      if (!pir) break;
      const dq = obs.self.q - pir.q, dr = obs.self.r - pir.r;
      if ((Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2 <= obs.self.shipStats.range) break;
      const dir = stepToward(obs.self, obs.chunk, pir);
      await actAndWait(t, dir === null ? { type: 'wait' } : { type: 'move', direction: dir });
    }
    r = await actAndWait(t, { type: 'attack', targetId: 'pir-test2' });
    check('ammo boosts damage and is consumed', r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('弾薬')
      && (r.obs.self.cargoDetail.ammo || 0) === 9, r.obs.self.lastResult.message
      + ' pos ' + r.obs.self.cx + ',' + r.obs.self.cy + ' ' + r.obs.self.q + ',' + r.obs.self.r
      + ' docked ' + r.obs.self.docked + ' pirates ' + JSON.stringify(r.obs.chunk.pirates));

    // persistence: blueprints / ship / items / completed jobs survive restart
    server.kill('SIGTERM'); await sleep(400);
    server = startServer(); await waitHealth();
    obs = (await api('GET', '/api/observe', null, t)).data;
    const st = (await api('GET', '/api/state')).data;
    check('blueprints/ship/items/jobs survive restart',
      obs.self.blueprints.includes('bpDestroyer') && obs.self.shipClass === 'destroyer'
      && obs.self.hangar.tritanium > 0
      && st.jobs.some(j => j.status === 'completed' && j.product === 'ship:destroyer'),
      'ship ' + obs.self.shipClass + ' bps ' + obs.self.blueprints.join(','));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function corpTerritoryTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [] };
  chunks['4,4'] = { cx: 4, cy: 4, type: 'ステーション', ores: [], pirates: [], rocks: [] };
  chunks['4,3'] = { cx: 4, cy: 3, type: 'ベルト', rocks: [], wrecks: [],
    ores: [{ id: 'ore-corp-test', q: 6, r: 11, type: 'veldspar', amount: 500 }],
    pirates: [
      { id: 'pir-bounty', q: 5, r: 7, hp: 40, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
      { id: 'pir-turret', q: 4, r: 10, hp: 10, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
    ] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const baseAgent = (id, name, token) => ({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 100000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4', '4,3'], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  });
  const ceo = baseAgent('agent-80', 'CorpCEO', 'corp-ceo-token');
  ceo.shipClass = 'cruiser'; ceo.ownedShips = ['frigate', 'cruiser'];
  ceo.hp = { shield: 150, armor: 130, hull: 110 }; ceo.cap = 230;
  ceo.skills = { cruiserPiloting: 1, destroyerPiloting: 3, spaceshipCommand: 2 };
  ceo.cargo = { sovereigntyMarker: 1, miningPlatform: 1, defenseTurret: 1 };
  const member = baseAgent('agent-81', 'CorpMember', 'corp-member-token');
  member.upgrades.mining = 4; member.hangar = { veldspar: 5 };
  const applicant = baseAgent('agent-82', 'CorpApplicant', 'corp-applicant-token');
  applicant.hangar = { veldspar: 10 };
  const target = baseAgent('agent-83', 'CorpTarget', 'corp-target-token');
  target.docked = false; target.q = 6; target.r = 7;
  const outsider = baseAgent('agent-84', 'TerritoryOutsider', 'outsider-token');
  outsider.docked = false; outsider.cx = 4; outsider.cy = 3; outsider.q = 7; outsider.r = 11;
  outsider.upgrades.mining = 4;
  const rivalCeo = baseAgent('agent-85', 'RivalCEO', 'rival-ceo-token');
  rivalCeo.shipClass = 'cruiser'; rivalCeo.ownedShips = ['frigate', 'cruiser'];
  rivalCeo.hp = { shield: 150, armor: 130, hull: 110 }; rivalCeo.cap = 230;
  rivalCeo.skills = { cruiserPiloting: 1, destroyerPiloting: 3, spaceshipCommand: 2 };
  const rival = baseAgent('agent-86', 'RivalDirector', 'rival-token');
  rival.shipClass = 'cruiser'; rival.ownedShips = ['frigate', 'cruiser'];
  rival.hp = { shield: 150, armor: 130, hull: 110 }; rival.cap = 230;
  rival.skills = { cruiserPiloting: 1, destroyerPiloting: 3, spaceshipCommand: 2 };
  rival.cargo = { sovereigntyMarker: 1 };
  // v4 world: no corps/wars/structures/sovereignty fields anywhere
  fs.writeFileSync(DATA, JSON.stringify({ version: 4, tick: 1000, chunks,
    agents: { 'agent-80': ceo, 'agent-81': member, 'agent-82': applicant, 'agent-83': target,
      'agent-84': outsider, 'agent-85': rivalCeo, 'agent-86': rival },
    market, events: [], nextId: 100, orders: [], trades: [], contracts: [], fleets: {}, chats: [], jobs: [],
    nextOrderId: 1, nextContractId: 1, nextFleetId: 1, nextJobId: 1, nextWreckId: 1 }));
  let server = startServer();
  try {
    await waitHealth();
    const t = 'corp-ceo-token', tM = 'corp-member-token', tA = 'corp-applicant-token',
      tT = 'corp-target-token', tO = 'outsider-token', tRC = 'rival-ceo-token', tR = 'rival-token';
    let obs = (await api('GET', '/api/observe', null, t)).data;
    check('v4->v5 migration: corp/territory/structure fields in observe',
      obs.corp === null && Array.isArray(obs.corps) && Array.isArray(obs.wars)
      && Array.isArray(obs.territories) && obs.chunk.sovereignty === null
      && obs.structureCatalog.some(s => s.id === 'sovereigntyMarker')
      && !!obs.items.defenseTurret && obs.blueprints.some(b => b.id === 'bpSovereigntyMarker'));

    let r = await actAndWait(t, { type: 'createCorp', name: 'テスト商会', ticker: 'TEST' });
    check('create corp (fee, CEO role)', r.obs.self.lastResult.ok && r.obs.corp
      && r.obs.corp.ticker === 'TEST' && r.obs.self.corpRole === 'ceo'
      && Math.abs(r.obs.self.isk - 99500) < 0.01, r.obs.self.lastResult.message);
    const corpId = r.obs.corp.id;
    r = await actAndWait(tM, { type: 'createCorp', name: '別商会', ticker: 'TEST' });
    check('duplicate ticker rejected', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    await actAndWait(t, { type: 'inviteCorp', targetId: 'agent-81' });
    await actAndWait(t, { type: 'inviteCorp', targetId: 'agent-83' });
    r = await actAndWait(tM, { type: 'acceptCorpInvite', corpId });
    check('invite + accept joins corp', r.obs.self.lastResult.ok && r.obs.self.corpId === corpId
      && r.obs.self.corpRole === 'member', r.obs.self.lastResult.message);
    await actAndWait(tT, { type: 'acceptCorpInvite', corpId });
    r = await actAndWait(tA, { type: 'applyCorp', corpId });
    check('corp application submitted', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'acceptCorpApplication', targetId: 'agent-82' });
    check('application accepted by CEO', r.obs.self.lastResult.ok
      && r.obs.corp.members.some(m => m.id === 'agent-82'), r.obs.self.lastResult.message);
    // market/instant-sale income tax: 10% of gross to corp (price drifts)
    r = await actAndWait(tA, { type: 'sellItems', itemType: 'veldspar', qty: 10 });
    obs = (await api('GET', '/api/observe', null, t)).data;
    const corpWalletAfterTax = obs.corp.wallet;
    check('corp tax on market sale income', r.obs.self.lastResult.ok
      && corpWalletAfterTax > 0
      && Math.abs(corpWalletAfterTax - (r.obs.self.isk - 100000 - r.obs.tutorial.rewardedCr) / 9) < 0.6,
      'applicant isk ' + r.obs.self.isk + ' corp wallet ' + obs.corp.wallet);
    r = await actAndWait(t, { type: 'kickCorp', targetId: 'agent-82' });
    check('kick member', r.obs.self.lastResult.ok
      && !r.obs.corp.members.some(m => m.id === 'agent-82'), r.obs.self.lastResult.message);
    // wallet + hangar permissions by role
    r = await actAndWait(tM, { type: 'donateCorpWallet', amount: 1000 });
    check('donate to corp wallet', r.obs.self.lastResult.ok
      && Math.abs(r.obs.corp.wallet - (corpWalletAfterTax + 1000)) < 0.01, r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'withdrawCorpWallet', amount: 100 });
    check('member cannot withdraw corp wallet', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'depositCorpHangar', itemType: 'veldspar', qty: 5 });
    check('member deposits corp hangar', r.obs.self.lastResult.ok
      && r.obs.corp.hangar.veldspar === 5, r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'withdrawCorpHangar', itemType: 'veldspar', qty: 5 });
    check('member cannot withdraw corp hangar', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'setCorpRole', targetId: 'agent-81', role: 'director' });
    check('CEO promotes director', r.obs.self.lastResult.ok
      && r.obs.corp.members.find(m => m.id === 'agent-81').role === 'director', r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'withdrawCorpWallet', amount: 400 });
    check('director withdraws corp wallet', r.obs.self.lastResult.ok
      && Math.abs(r.obs.corp.wallet - (corpWalletAfterTax + 600)) < 0.01, r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'withdrawCorpHangar', itemType: 'veldspar', qty: 5 });
    check('director withdraws corp hangar', r.obs.self.lastResult.ok
      && r.obs.self.hangar.veldspar === 5 && !r.obs.corp.hangar.veldspar, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'setCorpTax', rate: 0.10 });
    check('CEO sets corp tax rate', r.obs.self.lastResult.ok && r.obs.corp.taxRate === 0.1);
    r = await actAndWait(t, { type: 'setTerritoryTax', rate: 0.10 });
    check('CEO sets territory tax rate', r.obs.self.lastResult.ok && r.obs.corp.territoryTaxRate === 0.1);
    r = await actAndWait(tM, { type: 'chat', channel: 'corp', message: 'コープチャットテスト' });
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('corp chat visible to members', r.obs.self.lastResult.ok
      && obs.chats.some(c => c.channel === 'corp' && c.text.includes('コープチャット')));

    // rival corp + war declaration + high-sec aggression penalty
    r = await actAndWait(tRC, { type: 'createCorp', name: 'ライバル商会', ticker: 'RIVL' });
    const rivalCorpId = r.obs.corp.id;
    await actAndWait(tRC, { type: 'inviteCorp', targetId: 'agent-86' });
    await actAndWait(tR, { type: 'acceptCorpInvite', corpId: rivalCorpId });
    await actAndWait(tRC, { type: 'setCorpRole', targetId: 'agent-86', role: 'director' });
    await actAndWait(tRC, { type: 'donateCorpWallet', amount: 6000 });
    r = await actAndWait(t, { type: 'setCorpStanding', targetCorpId: rivalCorpId, standing: 'hostile' });
    check('corp standing set hostile', r.obs.self.lastResult.ok
      && r.obs.corp.standings['corp:' + rivalCorpId] === 'hostile', r.obs.self.lastResult.message);
    r = await actAndWait(tRC, { type: 'declareWar', corpId });
    check('war declared (fee from corp wallet, pending delay)', r.obs.self.lastResult.ok
      && r.obs.wars.some(w => w.status === 'pending' && w.attackerCorpId === rivalCorpId)
      && Math.abs(r.obs.corp.wallet - 1000) < 0.01, r.obs.self.lastResult.message);
    const warId = r.obs.wars.find(w => w.attackerCorpId === rivalCorpId).id;
    await actAndWait(tRC, { type: 'undock' });
    obs = (await api('GET', '/api/observe', null, tRC)).data;
    const iskBeforeIllegal = obs.self.isk;
    r = await actAndWait(tRC, { type: 'attack', targetId: 'agent-83' });
    check('high-sec attack before war active: 治安艦隊 fine + response',
      r.obs.self.lastResult.ok && r.obs.self.lastResult.message.includes('治安艦隊')
      && r.obs.self.isk < iskBeforeIllegal - 5000 && r.obs.self.securityStatus === -1,
      iskBeforeIllegal + ' -> ' + r.obs.self.isk + ' ' + r.obs.self.lastResult.message);

    // bounty corp tax (before claim: gross 270, tax 27)
    await actAndWait(tM, { type: 'undock' });
    r = await actAndWait(tM, { type: 'warp', cx: 12, cy: 11 });
    check('member warps to claim chunk', r.obs.self.lastResult.ok && r.obs.self.cx === 12 && r.obs.self.cy === 11,
      r.obs.self.lastResult.message);
    const iskMember0 = r.obs.self.isk;
    for (let i = 0; i < 80; i++) {
      const pirate0 = r.obs.chunk.pirates.find(p => p.id === 'pir-bounty');
      if (!pirate0) break;
      if (dist(r.obs.self, pirate0) > 2) {
        const dir = stepToward(r.obs.self, r.obs.chunk, pirate0);
        if (dir === null) break;
        r = await actAndWait(tM, { type: 'move', direction: dir });
        continue;
      }
      r = await actAndWait(tM, { type: 'attack', targetId: 'pir-bounty' });
      if (r.obs.self.lastResult.ok && r.obs.self.isk > iskMember0) break; // killed (bounty paid)
    }
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('corp tax on pirate bounty', r.obs.self.lastResult.ok
      && Math.abs(r.obs.self.isk - (iskMember0 + 243 + 150)) < 0.51 // +150 tutorial kill reward
      && Math.abs(obs.corp.wallet - (corpWalletAfterTax + 627)) < 0.01,
      'member ' + iskMember0 + '->' + r.obs.self.isk + ' wallet ' + obs.corp.wallet
      + ' ' + r.obs.self.lastResult.message);

    // CEO travels north and anchors the sovereignty marker in [12,11]
    await actAndWait(t, { type: 'undock' });
    for (let i = 0; i < 13; i++) r = await actAndWait(t, { type: 'move', direction: 2 }); // hex sector: center r12 -> NW edge -> cross
    check('CEO crossed into claim chunk', r.obs.self.cx === 12 && r.obs.self.cy === 11,
      'pos [' + r.obs.self.cx + ',' + r.obs.self.cy + '] ' + r.obs.self.q + ',' + r.obs.self.r);
    r = await actAndWait(t, { type: 'anchorStructure', structureType: 'sovereigntyMarker' });
    check('anchor sovereignty marker', r.obs.self.lastResult.ok
      && r.obs.chunk.structures.some(s => s.type === 'sovereigntyMarker'), r.obs.self.lastResult.message);
    await sleep(250);
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('sovereignty claimed after anchoring', !!obs.chunk.sovereignty
      && obs.chunk.sovereignty.corpId === corpId && obs.chunk.sovereignty.level >= 1
      && obs.chunk.structures.some(s => s.type === 'sovereigntyMarker' && s.status === 'online'),
      JSON.stringify(obs.chunk.sovereignty));
    const stSov = (await api('GET', '/api/state')).data;
    check('sovereignty + corps + wars in public state',
      stSov.territories.some(x => x.cx === 12 && x.cy === 11 && x.corpTicker === 'TEST')
      && stSov.corps.some(c => c.ticker === 'TEST' && c.territoryCount === 1)
      && stSov.chunks.find(c => c.cx === 12 && c.cy === 11).sovereignty.corpTicker === 'TEST');

    // territory benefits + non-member tax (legacy mining Lv4 -> 1 fitted mining laser: 18 -> 19 at Lv1 +3%)
    obs = (await api('GET', '/api/observe', null, tM)).data;
    // member warped to chunk center; walk adjacent to the vein at 12,17
    for (let i = 0; i < 12 && dist(obs.self, { q: 12, r: 17 }) > 1; i++) {
      const dir = stepToward(obs.self, obs.chunk, { q: 12, r: 17 });
      if (dir === null) break;
      obs = (await actAndWait(tM, { type: 'move', direction: dir })).obs;
    }
    r = await actAndWait(tM, { type: 'mine' });
    check('territory mining bonus for member (+5%)', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.veldspar || 0) >= 5, r.obs.self.lastResult.message);
    obs = (await api('GET', '/api/observe', null, t)).data;
    const walletBeforeTax = obs.corp.wallet;
    r = await actAndWait(tO, { type: 'mine' });
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('non-member territory mining tax to corp wallet', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.veldspar || 0) >= 4
      && obs.corp.wallet >= walletBeforeTax - 60, // minus possible upkeep tick
      'outsider cargo ' + r.obs.self.cargoDetail.veldspar + ' wallet ' + walletBeforeTax + '->' + obs.corp.wallet
      + ' ' + r.obs.self.lastResult.message);

    // structures-lite: mining platform + defense turret (turret kills pirate)
    await actAndWait(t, { type: 'move', direction: 3 }); // west
    r = await actAndWait(t, { type: 'anchorStructure', structureType: 'miningPlatform' });
    check('anchor mining platform in owned chunk', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    await actAndWait(t, { type: 'move', direction: 3 }); // west again
    obs = (await api('GET', '/api/observe', null, t)).data;
    const walletBeforeTurret = obs.corp.wallet;
    r = await actAndWait(t, { type: 'anchorStructure', structureType: 'defenseTurret' });
    check('anchor defense turret in owned chunk', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    // Lure pir-turret into turret range: send the member home so the
    // pirate targets the outsider, who walks south toward the CEO/turret.
    await actAndWait(tM, { type: 'warp', cx: 12, cy: 12 });
    for (let i = 0; i < 24; i++) {
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (!obs.chunk.pirates.some(p => p.id === 'pir-turret')
        && obs.chunk.structures.filter(s => s.status === 'online').length >= 3) break;
      const oObs = (await api('GET', '/api/observe', null, tO)).data;
      const dir = dist(oObs.self, obs.self) > 1
        ? stepToward(oObs.self, oObs.chunk, obs.self) : null;
      if (dir !== null) await actAndWait(tO, { type: 'move', direction: dir });
      else await sleep(200);
    }
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('structures online; turret killed pirate, bounty to corp wallet',
      obs.chunk.structures.filter(s => s.status === 'online').length >= 3
      && !obs.chunk.pirates.some(p => p.id === 'pir-turret')
      && obs.corp.wallet > walletBeforeTurret - 200, // turret bounty, unless upkeep hit
      'wallet ' + walletBeforeTurret + '->' + obs.corp.wallet
      + ' structures ' + obs.chunk.structures.map(s => s.type + ':' + s.status).join(',')
      + ' pirates ' + JSON.stringify(obs.chunk.pirates));

    // war becomes active (144 ticks at SOV_TIME_SCALE=600); then station PvP is legal
    for (let i = 0; i < 90; i++) {
      obs = (await api('GET', '/api/observe', null, tRC)).data;
      if (obs.wars.some(w => w.id === warId && w.status === 'active')) break;
      await sleep(250);
    }
    check('war activates after delay', obs.wars.some(w => w.id === warId && w.status === 'active'),
      JSON.stringify(obs.wars));
    const iskBeforeLegal = obs.self.isk;
    r = await actAndWait(tRC, { type: 'attack', targetId: 'agent-83' });
    check('station attack during active war is legal (no 治安艦隊 fine)',
      r.obs.self.lastResult.ok && r.obs.self.lastResult.message.includes('合法') === false
      && Math.abs(r.obs.self.isk - iskBeforeLegal) < 0.01
      && !r.obs.self.lastResult.message.includes('治安艦隊'),
      iskBeforeLegal + '->' + r.obs.self.isk + ' ' + r.obs.self.lastResult.message);

    // contest: rival director warps in and shoots the TCU into reinforcement
    await actAndWait(tR, { type: 'undock' });
    await actAndWait(tR, { type: 'warp', cx: 12, cy: 11 });
    for (let i = 0; i < 14; i++) { // walk into range of the TCU (anchored at 12,24)
      const o = (await api('GET', '/api/observe', null, tR)).data;
      const tcu = o.chunk.structures.find(x => x.type === 'sovereigntyMarker');
      if (!tcu || dist(o.self, tcu) <= o.self.shipStats.range) break;
      const dir = stepToward(o.self, o.chunk, tcu);
      if (dir === null) break;
      await actAndWait(tR, { type: 'move', direction: dir });
    }
    let reinforced = false;
    for (let i = 0; i < 14 && !reinforced; i++) {
      r = await actAndWait(tR, { type: 'attack', targetId: obs.chunk.structures
        ? (await api('GET', '/api/chunk?cx=12&cy=11')).data.structures.find(s => s.type === 'sovereigntyMarker').id
        : null });
      reinforced = r.obs.chunk.structures.some(s => s.type === 'sovereigntyMarker' && s.status === 'reinforced');
    }
    check('TCU enters reinforcement at 25% HP', reinforced, r.obs.self.lastResult.message);
    const tcuId = r.obs.chunk.structures.find(s => s.type === 'sovereigntyMarker').id;
    r = await actAndWait(tR, { type: 'attack', targetId: tcuId });
    check('reinforced TCU is invulnerable', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('強化モード'), r.obs.self.lastResult.message);
    await sleep(320); // reinforcement 6 ticks, then vulnerable window 12 ticks
    let destroyed = false;
    for (let i = 0; i < 6 && !destroyed; i++) {
      r = await actAndWait(tR, { type: 'attack', targetId: tcuId });
      destroyed = !r.obs.chunk.sovereignty
        && !r.obs.chunk.structures.some(s => s.id === tcuId);
    }
    check('TCU destroyed in vulnerability window, sovereignty lost', destroyed,
      r.obs.self.lastResult.message + ' sov=' + JSON.stringify(r.obs.chunk.sovereignty));
    r = await actAndWait(tR, { type: 'anchorStructure', structureType: 'sovereigntyMarker' });
    check('rival anchors own marker on unclaimed chunk', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    await sleep(250);
    obs = (await api('GET', '/api/observe', null, tR)).data;
    check('rival sovereignty claimed', !!obs.chunk.sovereignty
      && obs.chunk.sovereignty.corpId === rivalCorpId, JSON.stringify(obs.chunk.sovereignty));

    // spectator pairing: code -> read-only session
    {
      const pc = await api('POST', '/api/pairing-code', {}, tA);
      check('pairing code issued', pc.status === 201 && /^[A-Z2-9]{8}$/.test(pc.data.code), JSON.stringify(pc.data));
      const bad = await api('POST', '/api/spectator/link', { code: 'ZZZZZZZZ' });
      check('wrong pairing code rejected', bad.status === 401);
      const link = await api('POST', '/api/spectator/link', { code: pc.data.code });
      check('spectator link ok', link.status === 201 && !!link.data.spectatorToken && link.data.readOnly === true);
      const again = await api('POST', '/api/spectator/link', { code: pc.data.code });
      check('pairing code single-use', again.status === 401);
      const so = await api('GET', '/api/spectator/observe', null, link.data.spectatorToken);
      check('spectator observe shows private state', so.status === 200 && so.data.spectator === true
        && so.data.self.id === link.data.agentId && so.data.self.hangar !== undefined && !!so.data.skills,
        so.status + ' ' + JSON.stringify(so.data.self && so.data.self.name));
      const act = await api('POST', '/api/action', { type: 'wait' }, link.data.spectatorToken);
      check('spectator token cannot act (read-only)', act.status === 401);
      const obs2 = await api('GET', '/api/observe', null, link.data.spectatorToken);
      check('spectator token cannot use agent observe', obs2.status === 401);
      const pc2 = await api('POST', '/api/pairing-code', {}, tA);
      const link2 = await api('POST', '/api/spectator/link', { code: pc2.data.code });
      const rev = await api('POST', '/api/spectator/revoke-all', {}, tA);
      const after = await api('GET', '/api/spectator/observe', null, link2.data.spectatorToken);
      check('agent revoke-all kills spectator sessions', rev.status === 200 && rev.data.revoked >= 2 && after.status === 401,
        JSON.stringify(rev.data));
      const pc3 = await api('POST', '/api/pairing-code', {}, tA);
      const link3 = await api('POST', '/api/spectator/link', { code: pc3.data.code });
      await api('POST', '/api/spectator/unlink', {}, link3.data.spectatorToken);
      const afterUnlink = await api('GET', '/api/spectator/observe', null, link3.data.spectatorToken);
      check('spectator unlink works', afterUnlink.status === 401);
    }

    // persistence across restart
    server.kill('SIGTERM'); await sleep(400);
    server = startServer(); await waitHealth();
    obs = (await api('GET', '/api/observe', null, t)).data;
    const stAfter = (await api('GET', '/api/state')).data;
    check('corps/war/territory/structures survive restart',
      obs.corp && obs.corp.ticker === 'TEST' && obs.self.corpRole === 'ceo'
      && stAfter.territories.some(x => x.cx === 12 && x.cy === 11 && x.corpTicker === 'RIVL')
      && stAfter.wars.some(w => w.id === warId && w.status === 'active')
      && stAfter.structures.some(s => s.type === 'sovereigntyMarker' && s.corpTicker === 'RIVL'),
      'territories ' + JSON.stringify(stAfter.territories));

    // upkeep non-payment decays then drops sovereignty
    let dropped = false;
    for (let i = 0; i < 40 && !dropped; i++) {
      obs = (await api('GET', '/api/observe', null, tRC)).data;
      if (obs.corp && obs.corp.wallet > 0)
        await actAndWait(tRC, { type: 'withdrawCorpWallet', amount: Math.floor(obs.corp.wallet) });
      await sleep(700);
      const st = (await api('GET', '/api/state')).data;
      dropped = !st.territories.some(x => x.cx === 12 && x.cy === 11);
    }
    check('unpaid upkeep drops sovereignty', dropped);
    r = await actAndWait(tRC, { type: 'endWar', warId });
    check('CEO ends war', r.obs.self.lastResult.ok
      && !r.obs.wars.some(w => w.id === warId), r.obs.self.lastResult.message);
    r = await actAndWait(tM, { type: 'leaveCorp' });
    check('member leaves corp', r.obs.self.lastResult.ok && !r.obs.self.corpId, r.obs.self.lastResult.message);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function fittingTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [] };
  chunks['4,4'] = { cx: 4, cy: 4, type: 'ステーション', ores: [], pirates: [], rocks: [] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const baseAgent = (id, name, token) => ({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 500000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'], cargo: {}, hangar: {}, fleetId: null,
    corpId: null, corpRole: null, securityStatus: 0,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  });
  const captain = baseAgent('agent-70', 'FitCaptain', 'fit-token');
  captain.ownedShips = ['frigate', 'battleship'];
  captain.skills = { gunnery: 5, mining: 3, engineering: 3, shieldManagement: 3, hullUpgrades: 2,
    mechanics: 1, navigation: 2, exploration: 1, salvage: 1, cargoManagement: 2,
    capacitorManagement: 1, drones: 3, electronicSystems: 2, spaceshipCommand: 2, industry: 1,
    destroyerPiloting: 3, cruiserPiloting: 4, battleshipPiloting: 1 };
  captain.injectedSkills.push('shieldManagement', 'hullUpgrades', 'mechanics', 'exploration',
    'salvage', 'cargoManagement', 'capacitorManagement', 'drones', 'electronicSystems',
    'destroyerPiloting', 'cruiserPiloting', 'battleshipPiloting');
  captain.hangar = { largeRailgun: 2, shieldBooster: 1, sensorBooster: 2, cargoModule: 1,
    smallRailgun: 2, mediumRailgun2: 2, missileLauncher2: 1, droneBay: 1,
    shieldExtender2: 1, capBattery2: 1, ewarJammer: 1, webifier: 1,
    damageAmplifier2: 1, armorHardener2: 1, cargoExpander2: 1,
    weaponRig: 1, capacitorRig: 1,
    tritanium: 2000, pyerite: 500, damagedCircuit: 20, armorPlate: 10 };
  captain.hp = { shield: 30, armor: 50, hull: 50 };
  const legacy = baseAgent('agent-71', 'LegacyUpgrades', 'legacy-token');
  legacy.shipClass = 'cruiser'; legacy.ownedShips = ['frigate', 'cruiser'];
  legacy.upgrades = { weapon: 2, mining: 1, cargo: 1, shield: 1 };
  const buyer = baseAgent('agent-72', 'FitBuyer', 'fit-buyer-token');
  const victim = baseAgent('agent-73', 'FitVictim', 'fit-victim-token');
  victim.docked = false; victim.cx = 4; victim.cy = 3; victim.q = 6; victim.r = 5;
  victim.hp = { shield: 0, armor: 0, hull: 5 };
  const attacker = baseAgent('agent-74', 'FitAttacker', 'fit-attacker-token');
  attacker.docked = false; attacker.cx = 4; attacker.cy = 3; attacker.q = 5; attacker.r = 6;
  // v5 world: no fittings anywhere; upgrades still legacy levels
  fs.writeFileSync(DATA, JSON.stringify({ version: 5, tick: 2000, chunks,
    agents: { 'agent-70': captain, 'agent-71': legacy, 'agent-72': buyer,
      'agent-73': victim, 'agent-74': attacker },
    market, events: [], nextId: 100, orders: [], trades: [], contracts: [], fleets: {}, chats: [], jobs: [],
    corps: {}, wars: [], structures: [],
    nextOrderId: 1, nextContractId: 1, nextFleetId: 1, nextJobId: 1, nextWreckId: 1,
    nextCorpId: 1, nextWarId: 1, nextStructureId: 1 }));
  let server = startServer();
  try {
    await waitHealth();
    const t = 'fit-token', tL = 'legacy-token', tB = 'fit-buyer-token', tA = 'fit-attacker-token';
    let obs = (await api('GET', '/api/observe', null, t)).data;
    check('v5->v8 migration: puzzle catalog + default frigate fit packed',
      obs.fittingCatalog.length === 41
      && obs.fittingCatalog.every(m => Array.isArray(m.shape) && m.area >= 2 && m.ascii.includes('#')
        && m.cells.length === m.area)
      && obs.self.fitting.board.w === 5 && obs.self.fitting.board.h === 4
      && obs.self.fitting.slots.high.capacity === 3
      && obs.self.fitting.modules.some(m => m.id === 'smallRailgun')
      && fittingLegal(obs.self.fitting) && Array.isArray(obs.self.fitting.grid),
      'catalog ' + obs.fittingCatalog.length + ' board ' + JSON.stringify(obs.self.fitting.board)
        + ' grid ' + obs.self.fitting.grid.join('/'));
    const frigateCells = obs.self.fitting.board.usedCells, frigateModules = obs.self.fitting.modules.length;
    const frigateDmg = obs.self.shipStats.dmg, frigateRange = obs.self.shipStats.range;
    obs = (await api('GET', '/api/observe', null, tL)).data;
    check('legacy upgrades migrate to fitted modules',
      obs.self.upgrades.weapon === 0
      && obs.self.fitting.modules.filter(m => m.id === 'weaponModule').length === 3 // default + 2 legacy, board packs all
      && obs.self.fitting.modules.some(m => m.id === 'miningModule')
      && fittingLegal(obs.self.fitting),
      JSON.stringify(obs.self.fitting.modules.map(m => m.id)) + ' fill '
        + obs.self.fitting.board.fillPct + '%');

    // puzzle rejection: large gun is 6 cells long, frigate board is 5x4
    let r = await actAndWait(t, { type: 'fitModule', itemType: 'largeRailgun' });
    check('oversize shape rejection on frigate board', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('盤面'), r.obs.self.lastResult.message);
    // explicit placement: overlap and out-of-bounds rejected, rotation ok
    const occupied = new Set(obs.self.fitting.modules.flatMap(m => m.cells.map(c => c.join(','))));
    const firstMod = obs.self.fitting.modules[0];
    r = await actAndWait(t, { type: 'fitModule', moduleId: 'sensorBooster',
      x: firstMod.x, y: firstMod.y, rotation: firstMod.rotation });
    check('explicit placement overlap rejected', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('重な'), r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'fitModule', moduleId: 'sensorBooster', x: 99, y: 0, rotation: 0 });
    check('explicit placement out of bounds rejected', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('盤面'), r.obs.self.lastResult.message);
    let spot = null; // sensorBooster is vertical ##; rotation 1 makes it horizontal
    for (let y = 0; y < 4 && !spot; y++) for (let x = 0; x < 4; x++)
      if (!occupied.has(x + ',' + y) && !occupied.has((x + 1) + ',' + y)) spot = { x, y };
    r = await actAndWait(t, { type: 'fitModule', moduleId: 'sensorBooster',
      x: spot.x, y: spot.y, rotation: 1 });
    check('explicit rotated placement fits + range +1', r.obs.self.lastResult.ok
      && r.obs.self.shipStats.range === frigateRange + 1
      && fittingLegal(r.obs.self.fitting)
      && r.obs.self.fitting.modules.find(m => m.id === 'sensorBooster').rotation === 1,
      r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'unfitModule', itemType: 'sensorBooster' });
    check('unfit returns module to hangar', r.obs.self.lastResult.ok
      && (r.obs.self.hangar.sensorBooster || 0) === 2
      && r.obs.self.shipStats.range === frigateRange, r.obs.self.lastResult.message);
    const cargoBefore = r.obs.self.cargoMax;
    r = await actAndWait(t, { type: 'fitModule', itemType: 'cargoModule' });
    check('cargo module increases cargo capacity', r.obs.self.lastResult.ok
      && r.obs.self.cargoMax >= cargoBefore + 40, cargoBefore + ' -> ' + r.obs.self.cargoMax);
    await actAndWait(t, { type: 'unfitModule', itemType: 'capRecharger' });
    r = await actAndWait(t, { type: 'fitModule', itemType: 'smallRailgun' });
    check('third high-slot module fits frigate', r.obs.self.lastResult.ok
      && r.obs.self.fitting.slots.high.used === 3, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'fitModule', itemType: 'smallRailgun' });
    check('slot limit rejection', r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('スロット'), r.obs.self.lastResult.message);

    // battleship: strictly more cost/modules than frigate, fits the big guns
    r = await actAndWait(t, { type: 'switchShip', shipClass: 'battleship' });
    check('battleship puzzle board dwarfs frigate', r.obs.self.lastResult.ok
      && r.obs.self.fitting.board.w === 12 && r.obs.self.fitting.board.h === 9
      && r.obs.self.fitting.board.usedCells > frigateCells
      && r.obs.self.fitting.modules.length > frigateModules
      && fittingLegal(r.obs.self.fitting)
      && r.obs.self.shipStats.dmg > frigateDmg,
      'BS board 12x9 fill ' + r.obs.self.fitting.board.fillPct + '% modules '
        + r.obs.self.fitting.modules.length + ' dmg ' + r.obs.self.shipStats.dmg);
    const bsDmg = r.obs.self.shipStats.dmg;
    r = await actAndWait(t, { type: 'fitModule', itemType: 'largeRailgun' });
    check('battleship fits another large gun (damage up)', r.obs.self.lastResult.ok
      && r.obs.self.shipStats.dmg > bsDmg, r.obs.self.lastResult.message
        + ' dmg ' + bsDmg + '->' + r.obs.self.shipStats.dmg);
    r = await actAndWait(t, { type: 'fitModule', itemType: 'shieldBooster', active: true });
    check('active module fitted and switched on', r.obs.self.lastResult.ok
      && r.obs.self.fitting.modules.some(m => m.id === 'shieldBooster' && m.active)
      && r.obs.self.shipStats.activeDrain >= 6, r.obs.self.lastResult.message);
    // autoFit solver: pack a 20-module battleship wishlist from hangar+fit
    r = await actAndWait(t, { type: 'autoFit', moduleIds: [
      'largeRailgun', 'largeRailgun', 'largeRailgun', 'largeRailgun',
      'mediumRailgun2', 'mediumRailgun2', 'missileLauncher2', 'droneBay',
      'shieldExtender2', 'capBattery2', 'shieldBooster', 'ewarJammer', 'webifier', 'sensorBooster',
      'weaponModule', 'damageAmplifier2', 'armorHardener2', 'cargoExpander2',
      'weaponRig', 'capacitorRig'] });
    check('autoFit solver packs battleship wishlist (20 modules, high fill)',
      r.obs.self.lastResult.ok && r.obs.self.fitting.modules.length === 20
      && r.obs.self.fitting.board.fillPct >= 75 && fittingLegal(r.obs.self.fitting),
      r.obs.self.lastResult.message);
    await actAndWait(t, { type: 'undock' });
    await sleep(500);
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('active shield booster drains cap and boosts shield',
      obs.self.shipStats.activeDrain >= 6 && obs.self.hp.shield > 30,
      'shield ' + obs.self.hp.shield + ' drain ' + obs.self.shipStats.activeDrain);
    r = await actAndWait(t, { type: 'toggleModule', itemType: 'shieldBooster', active: false });
    check('toggle active module off', r.obs.self.lastResult.ok
      && obs.self.shipStats.activeDrain >= 0
      && !r.obs.self.fitting.modules.find(m => m.id === 'shieldBooster').active,
      r.obs.self.lastResult.message);
    // return and dock (warp home is same chunk; walk to station hex)
    for (let i = 0; i < 10; i++) {
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (obs.self.q === 12 && obs.self.r === 12) break;
      const dir = stepToward(obs.self, obs.chunk, { q: 12, r: 12 });
      if (dir === null) break;
      await actAndWait(t, { type: 'move', direction: dir });
    }
    r = await actAndWait(t, { type: 'dock' });
    check('dock after fitting sortie', r.obs.self.docked === true, r.obs.self.lastResult.message);

    // manufacture a fitting module, then trade one on the market
    r = await actAndWait(t, { type: 'buyBlueprint', blueprintId: 'bpSensorBooster' });
    check('buy fitting-module blueprint', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait(t, { type: 'startManufacturing', blueprintId: 'bpSensorBooster', runs: 1 });
    check('manufacture fitting module started', r.obs.self.lastResult.ok && r.obs.jobs.running === 1,
      r.obs.self.lastResult.message);
    for (let i = 0; i < 100; i++) { // sensor booster ~408 ticks / MFG_TIME_SCALE 6
      await sleep(100);
      obs = (await api('GET', '/api/observe', null, t)).data;
      if (!obs.jobs.running) break;
    }
    check('manufactured module delivered to hangar', obs.jobs.running === 0
      && (obs.self.hangar.sensorBooster || 0) === 3, JSON.stringify(obs.self.hangar.sensorBooster));
    r = await actAndWait(t, { type: 'placeOrder', side: 'sell', itemType: 'sensorBooster', price: 2000, qty: 1 });
    check('module sell order placed', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait(tB, { type: 'placeOrder', side: 'buy', itemType: 'sensorBooster', price: 2500, qty: 1 });
    check('module market trade settles into buyer hangar', r.obs.self.lastResult.ok
      && (r.obs.self.hangar.sensorBooster || 0) === 1, r.obs.self.lastResult.message);

    // destroyed ship drops about half its fitted modules into the wreck
    let wreck = null;
    for (let i = 0; i < 10 && !wreck; i++) { // shield may have regenerated meanwhile
      r = await actAndWait(tA, { type: 'attack', targetId: 'agent-73' });
      wreck = r.obs.chunk.wrecks.find(w => w.source === 'agent' && w.ownerName === 'FitVictim');
    }
    check('destroyed ship drops fitted modules in wreck', !!wreck
      && (wreck.loot.smallRailgun || 0) >= 1 && (wreck.loot.capRecharger || 0) >= 1,
      r.obs.self.lastResult.message + ' ' + JSON.stringify(wreck && wreck.loot));

    // NPC fits stay legal
    const st = (await api('GET', '/api/state')).data;
    check('all agent fittings legal on puzzle boards (no overlap, slots ok)',
      st.agents.every(a => fittingLegal(a.fitting)),
      st.agents.map(a => a.name + ' ' + a.fitting.board.w + 'x' + a.fitting.board.h
        + ' ' + a.fitting.board.fillPct + '%').join(' / '));
    check('fitting catalog in public state with shapes', Array.isArray(st.fittingCatalog)
      && st.fittingCatalog.length === 41
      && st.fittingCatalog.every(m => m.shape && m.area === m.cells.length)
      && st.fittingCatalog.some(m => m.id === 'largeRailgun2' && m.area === 7));
    // spectator ship-position module display data: per-agent fitting summary
    // (id/name/slot/active) in public state and in the sector (chunk) payload
    const capPub = st.agents.find(a => a.id === 'agent-70');
    check('public state exposes per-agent fitting summary for spectator',
      capPub && capPub.fitting.modules.filter(m => m.id === 'largeRailgun').length >= 3
      && capPub.fitting.modules.every(m => m.name && m.slot && typeof m.active === 'boolean'),
      capPub && capPub.fitting.modules.map(m => m.id + (m.active ? '*' : '')).join(','));
    const chunkPub = (await api('GET', '/api/chunk?cx=12&cy=12')).data;
    const capChunk = chunkPub.agents.find(a => a.id === 'agent-70');
    check('chunk payload exposes fitting placements at ship position',
      capChunk && capChunk.fitting.modules.some(m => m.id === 'shieldBooster' && m.slot === 'mid'
        && Array.isArray(m.cells))
      && capChunk.fitting.board.usedCells === capPub.fitting.board.usedCells
      && fittingLegal(capChunk.fitting));
    const page = await (await fetch(BASE + '/')).text();
    check('spectator page has puzzle board display + module chips',
      page.includes('モジュール表示') && page.includes('drawModuleChips')
      && page.includes('drawSelectedFitting') && page.includes('fittingChipsHtml')
      && page.includes('drawPuzzleBoard') && page.includes('fittingBoardHtml')
      && page.includes('パズル盤面'));
    // spectator detail tabs （船/ショップ/インベントリ）: public state must
    // expose owned hulls, inventory, derived stats, skills and shop catalogs
    check('public state exposes ship/shop/inventory tab data',
      capPub && Array.isArray(capPub.ownedShips)
      && capPub.ownedShips.map(s => s.shipClass).sort().join() === 'battleship,frigate'
      && capPub.ownedShips.every(s => s.fitting && s.stats && s.board && s.slots)
      && capPub.ownedShips.find(s => s.current).hp
      && capPub.shipStats.dmg > 0 && capPub.capMax > 0
      && capPub.inventory && capPub.inventory.hangar.items.some(i =>
        i.itemId === 'tritanium' && i.kind === 'mineral' && i.qty > 0 && i.value > 0)
      && capPub.inventory.totalValue > 0
      && capPub.skills.levels.battleshipPiloting === 1
      && Array.isArray(capPub.blueprints)
      && Array.isArray(st.shipCatalog) && st.shipCatalog.length === 5
      && st.shipCatalog.find(s => s.shipClass === 'battleship').skillReq.skillId === 'battleshipPiloting'
      && st.shopCatalog && st.shopCatalog.skillBooks.length >= 29
      && st.shopCatalog.blueprints.length > 41,
      capPub && JSON.stringify(capPub.ownedShips.map(s => s.shipClass))
        + ' inv ' + (capPub && capPub.inventory.totalValue));
    check('spectator page has ship/shop/inventory detail tabs',
      page.includes('data-detail-tab="ship"') && page.includes('data-detail-tab="shop"')
      && page.includes('data-detail-tab="inventory"')
      && page.includes('>船</button>') && page.includes('>ショップ</button>')
      && page.includes('>インベントリ</button>')
      && page.includes('shipTabHtml') && page.includes('shopTabHtml')
      && page.includes('inventoryTabHtml') && page.includes('持っていない艦')
      && page.includes('renderAgentDetail'));

    // persistence: battleship fitting survives restart, frigate fitting kept separately
    const bsObs = (await api('GET', '/api/observe', null, t)).data;
    const bsModules = bsObs.self.fitting.modules.length;
    const bsPlacements = JSON.stringify(bsObs.self.fitting.modules
      .map(m => [m.id, m.x, m.y, m.rotation]));
    server.kill('SIGTERM'); await sleep(400);
    server = startServer(); await waitHealth();
    obs = (await api('GET', '/api/observe', null, t)).data;
    check('fitting placements survive restart (per-ship)', obs.self.shipClass === 'battleship'
      && obs.self.fitting.modules.length === bsModules
      && JSON.stringify(obs.self.fitting.modules.map(m => [m.id, m.x, m.y, m.rotation])) === bsPlacements
      && obs.self.fittings.frigate.modules.length >= 3
      && obs.self.fittings.battleship.board.usedCells > obs.self.fittings.frigate.board.usedCells
      && fittingLegal(obs.self.fitting),
      'BS modules ' + obs.self.fitting.modules.length + ' frigate modules '
        + obs.self.fittings.frigate.modules.length);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}



async function puzzleMigrationTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const agent = {
    id: 'agent-90', name: 'PuzzleMigrant', isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update('puzzle-token').digest('hex'),
    isk: 10000, shipClass: 'battleship', ownedShips: ['frigate', 'battleship'],
    hp: { shield: 260, armor: 220, hull: 180 }, cap: 320,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'], cargo: {}, hangar: {},
    fleetId: null, corpId: null, corpRole: null, securityStatus: 0,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    // v7 fittings: no placements; 10 large guns exceed high slots (8)
    fittings: {
      frigate: [{ id: 'smallRailgun', active: false }, { id: 'miningModule', active: false }],
      battleship: Array.from({ length: 10 }, () => ({ id: 'largeRailgun', active: false }))
        .concat([{ id: 'shieldBooster', active: true }, { id: 'weaponRig', active: false }]),
    },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: { battleshipPiloting: 1 }, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  };
  fs.writeFileSync(DATA, JSON.stringify({ version: 7, tick: 3000, chunks,
    agents: { 'agent-90': agent }, market, events: [], nextId: 100,
    orders: [], trades: [], contracts: [], fleets: {}, chats: [], jobs: [],
    corps: {}, wars: [], structures: [], commissions: [],
    nextOrderId: 1, nextContractId: 1, nextFleetId: 1, nextJobId: 1, nextWreckId: 1,
    nextCorpId: 1, nextWarId: 1, nextStructureId: 1, nextCommissionId: 1 }));
  const server = startServer();
  try {
    await waitHealth();
    const obs = (await api('GET', '/api/observe', null, 'puzzle-token')).data;
    const bs = obs.self.fitting;
    const largeFitted = bs.modules.filter(m => m.id === 'largeRailgun').length;
    check('v7->v8 migration packs fittings, overflow to hangar, nothing lost',
      fittingLegal(bs) && fittingLegal(obs.self.fittings.frigate)
      && largeFitted <= 8
      && largeFitted + (obs.self.hangar.largeRailgun || 0) === 10
      && bs.modules.some(m => m.id === 'shieldBooster' && m.active),
      'large fitted ' + largeFitted + ' hangar ' + (obs.self.hangar.largeRailgun || 0)
        + ' fill ' + bs.board.fillPct + '%');
    // optimizeFitting alias repacks current + hangar
    const r = await actAndWait('puzzle-token', { type: 'optimizeFitting' });
    check('optimizeFitting repacks legally', r.obs.self.lastResult.ok
      && fittingLegal(r.obs.self.fitting), r.obs.self.lastResult.message);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function commissionTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [] };
  chunks['4,4'] = { cx: 4, cy: 4, type: 'ステーション', rocks: [], pirates: [], wrecks: [],
    ores: [{ type: 'veldspar', q: 2, r: 2, amount: 100000 }] }; // keep NPCs busy mining
  chunks['5,4'].pirates = [
    { id: 'pir-sos1', q: 7, r: 6, hp: 10, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
    { id: 'pir-sos2', q: 5, r: 5, hp: 10, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
    { id: 'pir-sos3', q: 4, r: 6, hp: 10, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 },
  ];
  chunks['6,4'].pirates = [
    { id: 'pir-bounty', q: 6, r: 6, hp: 10, maxHp: 50, dmg: 1, range: 2, respawnAt: 0 }];
  chunks['3,4'].pirates = [
    { id: 'pir-esc', q: 7, r: 6, hp: 500, maxHp: 500, dmg: 1, range: 2, respawnAt: 0 }];
  chunks['2,4'].pirates = [
    { id: 'pir-death', q: 7, r: 6, hp: 500, maxHp: 500, dmg: 60, range: 2, respawnAt: 0 }]; // 3 hits kill: SOS post must land first
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const seed = (id, name, token, over) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 10000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'], cargo: {}, hangar: {},
    fleetId: null, corpId: null, corpRole: null, securityStatus: 0, blueprints: [],
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 }, fittings: { frigate: [] },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, over || {});
  const agents = {
    'agent-201': seed('agent-201', 'Req', 'req-token',
      { cx: 5, cy: 4, docked: false, visited: ['4,4', '5,4', '6,4'] }),
    'agent-202': seed('agent-202', 'Rescuer', 'rescuer-token',
      { cx: 5, cy: 4, q: 5, r: 6, docked: false, visited: ['4,4', '5,4', '6,4'] }),
    'agent-203': seed('agent-203', 'Deliverer', 'deliverer-token',
      { hangar: { veldspar: 20, ammo: 5 } }),
    'agent-204': seed('agent-204', 'Scouty', 'scout-token', { visited: ['4,4', '6,3'] }),
    'agent-205': seed('agent-205', 'EscapeReq', 'escape-token',
      { cx: 3, cy: 4, docked: false, visited: ['4,4', '3,4'] }),
    'agent-206': seed('agent-206', 'DeathReq', 'death-token',
      { visited: ['4,4', '2,4'] }), // docked until the death test warps in
  };
  // v6 seed: commissions must backfill via migration
  fs.writeFileSync(DATA, JSON.stringify({ version: 6, tick: 10, chunks, agents, market,
    events: [], nextId: 300, orders: [], trades: [], contracts: [], fleets: {}, chats: [],
    jobs: [], corps: {}, wars: [], structures: [] }));
  let server = startServer();
  try {
    await waitHealth();
    let st = (await api('GET', '/api/state')).data;
    check('v6->v7 migration: commissions/sos in state',
      Array.isArray(st.commissions) && Array.isArray(st.sos) && st.chunks.every(c => 'sos' in c));
    const tReq = 'req-token', tRes = 'rescuer-token', tDel = 'deliverer-token', tScout = 'scout-token';
    // --- SOS rescue: escrow, self-accept rejection, threat kill pays ---
    let r = await actAndWait(tReq, { type: 'postCommission', kind: 'rescue', reward: 100 });
    const sos = r.obs.commissions.minePosted.find(c => c.kind === 'rescue');
    check('SOS posted with threat snapshot + escrow deducted',
      r.obs.self.lastResult.ok && !!sos && sos.threat.count === 3
      && Math.abs(r.obs.self.isk - (10000 - 100 - 1)) < 0.01,
      r.obs.self.lastResult.message + ' isk ' + r.obs.self.isk);
    r = await actAndWait(tReq, { type: 'acceptCommission', commissionId: sos.id });
    check('self-accept commission rejected', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    const rescuerIsk0 = (await api('GET', '/api/observe', null, tRes)).data.self.isk;
    r = await actAndWait(tRes, { type: 'acceptCommission', commissionId: sos.id });
    check('rescuer accepts SOS (engaged in sector)',
      r.obs.self.lastResult.ok && r.obs.commissions.mineAccepted.some(c => c.id === sos.id && c.engaged),
      r.obs.self.lastResult.message);
    for (const pid of ['pir-sos1', 'pir-sos2', 'pir-sos3'])
      r = await actAndWait(tRes, { type: 'attack', targetId: pid });
    st = (await api('GET', '/api/state')).data;
    const sosDone = st.commissions.find(c => c.id === sos.id);
    check('rescue completes when accepter kills all threats, reward paid',
      !!sosDone && sosDone.status === 'completed' && sosDone.paidIsk === 100
      && r.obs.self.isk >= rescuerIsk0 + 100,
      JSON.stringify(sosDone && { status: sosDone.status, paid: sosDone.paidIsk })
      + ' isk ' + rescuerIsk0 + '->' + r.obs.self.isk);
    // --- fake SOS rejected (no pirates near now) ---
    await sleep(1400); // let the 30-tick SOS cooldown pass so the threat check is what fires
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'rescue', reward: 100 });
    check('SOS without nearby pirates rejected', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    // --- delivery + manufacture commissions ---
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'delivery', itemType: 'veldspar', qty: 10, reward: 50 });
    const del = r.obs.commissions.minePosted.find(c => c.kind === 'delivery');
    await actAndWait(tDel, { type: 'acceptCommission', commissionId: del.id });
    const delIsk0 = (await api('GET', '/api/observe', null, tDel)).data.self.isk;
    r = await actAndWait(tDel, { type: 'completeCommission', commissionId: del.id });
    const reqObs = (await api('GET', '/api/observe', null, tReq)).data;
    check('delivery commission settles into requester hangar + pays',
      r.obs.self.lastResult.ok && (reqObs.self.hangar.veldspar || 0) >= 10
      && Math.abs(r.obs.self.isk - (delIsk0 + 50)) < 0.01,
      r.obs.self.lastResult.message + ' hangar ' + JSON.stringify(reqObs.self.hangar));
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'manufacture', itemType: 'ammo', qty: 2, reward: 100 });
    const mfg = r.obs.commissions.minePosted.find(c => c.kind === 'manufacture');
    await actAndWait(tDel, { type: 'acceptCommission', commissionId: mfg.id });
    r = await actAndWait(tDel, { type: 'completeCommission', commissionId: mfg.id });
    check('manufacture commission delivers like delivery',
      r.obs.self.lastResult.ok
      && ((await api('GET', '/api/observe', null, tReq)).data.self.hangar.ammo || 0) >= 2,
      r.obs.self.lastResult.message);
    // --- bounty commission ---
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'bounty', cx: 14, cy: 12, kills: 1, reward: 100 });
    const bounty = r.obs.commissions.minePosted.find(c => c.kind === 'bounty');
    await actAndWait(tRes, { type: 'acceptCommission', commissionId: bounty.id });
    await actAndWait(tRes, { type: 'warp', cx: 14, cy: 12 });
    for (let i = 0; i < 8; i++) { // pirate may have moved; close in and shoot
      r = await actAndWait(tRes, { type: 'attack', targetId: 'pir-bounty' });
      if (r.obs.self.lastResult.ok) break;
      const pir = r.obs.chunk.pirates.find(x => x.id === 'pir-bounty');
      if (!pir) break;
      const dir = stepToward(r.obs.self, r.obs.chunk, pir);
      if (dir === null) break;
      await actAndWait(tRes, { type: 'move', direction: dir });
    }
    st = (await api('GET', '/api/state')).data;
    const bountyDone = st.commissions.find(c => c.id === bounty.id);
    check('bounty commission progress + completion on sector kill',
      !!bountyDone && bountyDone.status === 'completed' && bountyDone.progress === 1
      && bountyDone.paidIsk === 100, JSON.stringify(bountyDone && bountyDone.status));
    // --- scout commission ---
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'scout', cx: 14, cy: 11, reward: 100 });
    const scout = r.obs.commissions.minePosted.find(c => c.kind === 'scout');
    await actAndWait(tScout, { type: 'acceptCommission', commissionId: scout.id });
    await actAndWait(tScout, { type: 'undock' });
    const scoutIsk0 = (await api('GET', '/api/observe', null, tScout)).data.self.isk;
    await actAndWait(tScout, { type: 'warp', cx: 14, cy: 11 });
    await sleep(200);
    st = (await api('GET', '/api/state')).data;
    const scoutDone = st.commissions.find(c => c.id === scout.id);
    check('scout commission completes on entering sector + pays',
      !!scoutDone && scoutDone.status === 'completed'
      && (await api('GET', '/api/observe', null, tScout)).data.self.isk >= scoutIsk0 + 100,
      JSON.stringify(scoutDone && scoutDone.status));
    // --- cancel refund (fee sunk) ---
    const iskBeforeCancel = (await api('GET', '/api/observe', null, tReq)).data.self.isk;
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'delivery', itemType: 'scordite', qty: 5, reward: 50 });
    const cancelMe = r.obs.commissions.minePosted.find(c => c.kind === 'delivery');
    r = await actAndWait(tReq, { type: 'cancelCommission', commissionId: cancelMe.id });
    check('cancel refunds escrow (posting fee sunk)',
      r.obs.self.lastResult.ok && Math.abs(r.obs.self.isk - (iskBeforeCancel - 1)) < 0.01,
      iskBeforeCancel + ' -> ' + r.obs.self.isk);
    // --- abandon returns to board; immediate re-accept blocked ---
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'bounty', cx: 11, cy: 11, kills: 1, reward: 100 });
    const abandonMe = r.obs.commissions.minePosted.find(c => c.kind === 'bounty');
    await actAndWait(tRes, { type: 'acceptCommission', commissionId: abandonMe.id });
    r = await actAndWait(tRes, { type: 'abandonCommission', commissionId: abandonMe.id });
    const backOpen = r.obs.commissions.open.some(c => c.id === abandonMe.id);
    r = await actAndWait(tRes, { type: 'acceptCommission', commissionId: abandonMe.id });
    check('abandon returns commission to board, re-accept cooldown',
      backOpen && r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    await actAndWait(tReq, { type: 'cancelCommission', commissionId: abandonMe.id });
    // --- expiry refund ---
    const iskBeforeExpiry = (await api('GET', '/api/observe', null, tReq)).data.self.isk;
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'bounty', cx: 10, cy: 12, kills: 1, reward: 100, durationTicks: 30 });
    const expireMe = r.obs.commissions.minePosted.find(c => c.kind === 'bounty');
    let expired = null;
    for (let i = 0; i < 50 && !(expired && expired.status === 'expired'); i++) {
      await sleep(200);
      st = (await api('GET', '/api/state')).data;
      expired = st.commissions.find(c => c.id === expireMe.id);
    }
    const iskAfterExpiry = (await api('GET', '/api/observe', null, tReq)).data.self.isk;
    check('expiry refunds escrow',
      !!expired && expired.status === 'expired' && expired.refundedIsk === 100
      && Math.abs(iskAfterExpiry - (iskBeforeExpiry - 1)) < 0.01,
      JSON.stringify(expired && expired.status) + ' isk ' + iskBeforeExpiry + '->' + iskAfterExpiry);
    // --- requester escapes: full refund when accepter never engaged ---
    r = await actAndWait('escape-token', { type: 'postCommission', kind: 'rescue', reward: 100 });
    const escSos = r.obs.commissions.minePosted.find(c => c.kind === 'rescue');
    await actAndWait(tRes, { type: 'acceptCommission', commissionId: escSos.id });
    await actAndWait('escape-token', { type: 'warp', cx: 12, cy: 12 });
    await sleep(200);
    st = (await api('GET', '/api/state')).data;
    const escDone = st.commissions.find(c => c.id === escSos.id);
    const escIsk = (await api('GET', '/api/observe', null, 'escape-token')).data.self.isk;
    check('requester escape expires SOS with refund (accepter not engaged)',
      !!escDone && escDone.status === 'expired' && escDone.refundedIsk === 100
      && Math.abs(escIsk - 9999) < 0.01,
      JSON.stringify(escDone && { s: escDone.status, refund: escDone.refundedIsk }) + ' isk ' + escIsk);
    // --- requester death: commission fails, refund ---
    await actAndWait('death-token', { type: 'undock' });
    await actAndWait('death-token', { type: 'warp', cx: 10, cy: 12 }); // pirate hits for 60/tick
    r = await actAndWait('death-token', { type: 'postCommission', kind: 'rescue', reward: 100 });
    await sleep(400);
    // death settles in the same tick the SOS posts, so it may already be
    // resolved (not in minePosted); find it in the public commission list
    const deathSos = (await api('GET', '/api/state')).data.commissions
      .find(c => c.kind === 'rescue' && c.requesterName === 'DeathReq');
    st = (await api('GET', '/api/state')).data;
    const deathDone = st.commissions.find(c => c.id === deathSos.id);
    const deathObs = (await api('GET', '/api/observe', null, 'death-token')).data;
    check('requester death fails SOS with refund',
      !!deathDone && deathDone.status === 'failed' && deathDone.refundedIsk === 100
      && deathObs.self.docked && Math.abs(deathObs.self.isk - 9999) < 0.01,
      JSON.stringify(deathDone && deathDone.status) + ' isk ' + deathObs.self.isk);
    // --- restart recovery of an open commission + escrow ---
    r = await actAndWait(tReq, { type: 'postCommission', kind: 'delivery', itemType: 'veldspar', qty: 5, reward: 50 });
    const persistMe = r.obs.commissions.minePosted.find(c => c.kind === 'delivery');
    const iskAtRestart = r.obs.self.isk;
    server.kill('SIGTERM'); await sleep(400);
    server = startServer(); await waitHealth();
    const obsAfter = (await api('GET', '/api/observe', null, tReq)).data;
    check('open commission + escrow survive restart',
      obsAfter.commissions.minePosted.some(c => c.id === persistMe.id && c.escrowIsk === 50)
      && Math.abs(obsAfter.self.isk - iskAtRestart) < 0.01,
      JSON.stringify(obsAfter.commissions.minePosted.map(c => c.id)));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function npcRescueTest() {
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [] };
  chunks['4,4'] = { cx: 4, cy: 4, type: 'ステーション', rocks: [], pirates: [], wrecks: [],
    ores: [{ type: 'veldspar', q: 2, r: 2, amount: 100000 }] };
  chunks['5,4'].pirates = [
    { id: 'pir-strong', q: 8, r: 6, hp: 400, maxHp: 400, dmg: 12, range: 2, respawnAt: 0 }];
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const base = {
    isNPC: true, tokenHash: crypto.createHash('sha256').update('npc').digest('hex'),
    cargo: {}, hangar: {}, fleetId: null, corpId: null, corpRole: null, securityStatus: 0,
    blueprints: [], upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  };
  const agents = {
    'agent-301': Object.assign({}, base, { id: 'agent-301', name: '採掘屋ミオ', personality: 'miner',
      isk: 10000, shipClass: 'frigate', ownedShips: ['frigate'], fittings: { frigate: [] },
      hp: { shield: 20, armor: 20, hull: 30 }, cap: 120,
      cx: 5, cy: 4, q: 6, r: 6, docked: false, visited: ['4,4', '5,4'] }),
    'agent-302': Object.assign({}, base, { id: 'agent-302', name: '海賊狩りレン', personality: 'hunter',
      isk: 1000, shipClass: 'cruiser', ownedShips: ['frigate', 'cruiser'],
      fittings: { frigate: [], cruiser: [] },
      hp: { shield: 150, armor: 130, hull: 110 }, cap: 230,
      cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4', '5,4'],
      skills: { cruiserPiloting: 1, destroyerPiloting: 3, spaceshipCommand: 2, gunnery: 3 } }),
  };
  fs.writeFileSync(DATA, JSON.stringify({ version: 6, tick: 10, chunks, agents, market,
    events: [], nextId: 400, orders: [], trades: [], contracts: [], fleets: {}, chats: [],
    jobs: [], corps: {}, wars: [], structures: [] }));
  const server = startServer();
  try {
    await waitHealth();
    let sosSeen = null, completed = null;
    const mioHexes = new Set();
    for (let i = 0; i < 200 && !completed; i++) {
      await sleep(100);
      const st = (await api('GET', '/api/state')).data;
      const mio = st.agents.find(a => a.name === '採掘屋ミオ');
      if (mio) mioHexes.add(mio.cx + ',' + mio.cy + ':' + mio.q + ',' + mio.r);
      const sos = (st.commissions || []).find(c => c.kind === 'rescue' && c.requesterName === '採掘屋ミオ');
      if (sos && !sosSeen) sosSeen = sos;
      if (sos && sos.status === 'completed') completed = sos;
    }
    const st = (await api('GET', '/api/state')).data;
    const ren = st.agents.find(a => a.name === '海賊狩りレン');
    const mio = st.agents.find(a => a.name === '採掘屋ミオ');
    check('NPC outmatched posts SOS with scaled reward',
      !!sosSeen && sosSeen.reward >= 500 && sosSeen.threat && sosSeen.threat.totalHp >= 300,
      JSON.stringify(sosSeen && { reward: sosSeen.reward, threat: sosSeen.threat }));
    check('レン accepts and completes NPC rescue, gets paid',
      !!completed && completed.accepterName === '海賊狩りレン' && completed.paidIsk >= 500
      && ren && ren.isk > 1000 + 500,
      JSON.stringify(completed && { by: completed.accepterName, paid: completed.paidIsk })
      + ' ren isk ' + (ren && ren.isk));
    check('ミオ survives and kites instead of circling in place',
      !!mio && mio.hp.hull > 0 && mioHexes.size >= 3,
      'hexes ' + mioHexes.size + ' hull ' + (mio && mio.hp.hull));
    check('SOS + rescue events announced',
      st.events.some(e => e.text.includes('SOS')) && st.events.some(e => e.text.includes('救難')),
      st.events.filter(e => e.text.includes('SOS') || e.text.includes('救難')).map(e => e.text).join(' | ').slice(0, 200));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function npcFittingDiversityTest() {
  // Regression: NPCs used to stall on legacy upgrade modules (unaffordable
  // wish-list head blocked cheaper modules; full board never replaced weak
  // modules). Seed docked NPCs with CR + skills and a legacy-heavy fit.
  const crypto = require('crypto');
  const chunks = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunks[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [] };
  chunks['4,4'] = { cx: 4, cy: 4, type: 'ステーション', ores: [], pirates: [], rocks: [], wrecks: [] };
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const skills = { mining: 3, gunnery: 3, navigation: 2, engineering: 3, exploration: 2,
    salvage: 2, drones: 2, electronicSystems: 2, shieldManagement: 3, cargoManagement: 2,
    capacitorManagement: 1, mechanics: 1, hullUpgrades: 2, spaceshipCommand: 2, trade: 2 };
  const base = {
    isNPC: true, tokenHash: crypto.createHash('sha256').update('npc').digest('hex'),
    isk: 60000, shipClass: 'frigate', ownedShips: ['frigate'],
    fittings: { frigate: ['smallRailgun', 'miningModule', 'capRecharger', 'shieldModule', 'cargoModule']
      .map(id => ({ id, active: false })) },
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'],
    cargo: {}, hangar: {}, fleetId: null, corpId: null, corpRole: null, securityStatus: 0,
    blueprints: [], upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering',
      ...Object.keys(skills)],
    skillProgress: {}, skillQueue: [], queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  };
  const defs = [['agent-401', '採掘屋ミオ', 'miner'], ['agent-402', '海賊狩りレン', 'hunter'],
    ['agent-403', '探検家ソラ', 'explorer'], ['agent-404', '商人ユキ', 'trader']];
  const agents = {};
  for (const [id, name, personality] of defs)
    agents[id] = Object.assign({}, base, { id, name, personality,
      fittings: { frigate: base.fittings.frigate.map(e => ({ ...e })) } });
  fs.writeFileSync(DATA, JSON.stringify({ version: 8, tick: 10, chunks, agents, market,
    events: [], nextId: 500, orders: [], trades: [], contracts: [], fleets: {}, chats: [],
    jobs: [], corps: {}, wars: [], structures: [], commissions: [] }));
  const server = startServer();
  try {
    await waitHealth();
    const legacy = new Set(['weaponModule', 'miningModule', 'cargoModule', 'shieldModule', 'smallRailgun', 'capRecharger']); // legacy + starter fit
    let summary = null;
    for (let i = 0; i < 300; i++) {
      await sleep(100);
      const st = (await api('GET', '/api/state')).data;
      summary = defs.map(([, name]) => {
        const a = st.agents.find(x => x.name === name);
        const ids = a ? a.fitting.modules.map(m => m.id) : [];
        return { name, ids, distinct: new Set(ids).size,
          nonLegacy: ids.filter(id => !legacy.has(id)) };
      });
      const total = new Set(summary.flatMap(x => x.ids)).size;
      if (summary.every(x => x.distinct >= 4 && x.nonLegacy.length >= 1) && total >= 12) break;
    }
    const totalDistinct = new Set(summary.flatMap(x => x.ids)).size;
    check('NPCs fit diverse modules (each >=4 distinct, >=1 non-legacy)',
      summary.every(x => x.distinct >= 4 && x.nonLegacy.length >= 1),
      summary.map(x => x.name + ':' + x.distinct + '種[' + x.ids.join(',') + ']').join(' '));
    check('NPC fitting diversity across captains >=12 distinct types',
      totalDistinct >= 12, 'total ' + totalDistinct);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}



async function worldExpansionTest() {
  // Hexagonal universe: radius 12 at both levels (469 sectors x 469 cells).
  // Part A: v8 square -> v9 square -> v10 hexagon chain (center anchored).
  // Part B: v9 square -> v10 hexagon with clamp/merge of outside sectors.
  const crypto = require('crypto');
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const seed = (id, name, token, over) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 7777, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx: 4, cy: 4, q: 6, r: 6, docked: true, visited: ['4,4'], cargo: {}, hangar: {},
    fleetId: null, corpId: null, corpRole: null, securityStatus: 0, blueprints: [],
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 }, fittings: { frigate: [] },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, over || {});
  const chunksA = {};
  for (let cx = 0; cx < 9; cx++) for (let cy = 0; cy < 9; cy++)
    chunksA[cx + ',' + cy] = { cx, cy, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null };
  chunksA['4,4'] = { cx: 4, cy: 4, type: 'ステーション', sovereignty: null,
    ores: [{ id: 'ore-home', q: 2, r: 2, type: 'veldspar', amount: 500 }],
    pirates: [], rocks: [{ q: 1, r: 1 }],
    wrecks: [{ id: 'wreck-home', q: 6, r: 5, tier: 2, source: 'field', ownerName: null,
      killerName: null, salvageLeft: 3, loot: {}, createdTick: 0, expiresTick: 0 }] };
  chunksA['5,4'].pirates = [{ id: 'pir-x', q: 7, r: 6, hp: 33, maxHp: 50, dmg: 2, range: 2, respawnAt: 0 }];
  chunksA['5,4'].sovereignty = { corpId: 'corp-1', claimedTick: 0, activity: 50,
    unpaidPeriods: 0, nextUpkeepTick: 999999999 };
  const agentsA = {
    'agent-mig': seed('agent-mig', 'Migra', 'mig-token',
      { visited: ['4,4', '5,4', '0,0', '8,8'], recentHexes: ['4,4:6,6'],
        cargo: { veldspar: 12 }, corpId: 'corp-1', corpRole: 'ceo' }),
    'agent-edge': seed('agent-edge', 'Edgy', 'edge-token',
      { cx: 8, cy: 4, q: 12, r: 6, docked: false, visited: ['4,4', '8,4'], cargo: {} }),
  };
  const corpsA = { 'corp-1': { id: 'corp-1', name: '移行商会', ticker: 'MIG', ceoId: 'agent-mig',
    members: ['agent-mig'], roles: { 'agent-mig': 'ceo' }, invites: [], applications: [],
    wallet: 1234, hangar: { veldspar: 10 }, taxRate: 0.1, territoryTaxRate: 0.1,
    standings: {}, color: '#ffcc66', createdTick: 0 } };
  const structuresA = [{ id: 'struct-1', type: 'sovereigntyMarker', corpId: 'corp-1',
    cx: 5, cy: 4, q: 6, r: 6, hp: 500, maxHp: 500, status: 'online',
    anchoredBy: 'agent-mig', createdTick: 0, completesTick: 0 }];
  const commissionsA = [{ id: 'comm-1', kind: 'bounty', status: 'open', requesterId: 'agent-mig',
    accepterId: null, cx: 6, cy: 4, title: '討伐: [6,4] の海賊 2 隻', reward: 500,
    escrowIsk: 500, killsNeeded: 2, progress: 0, createdTick: 0, expiresTick: 999999999 }];
  fs.writeFileSync(DATA, JSON.stringify({ version: 8, tick: 100, chunks: chunksA, agents: agentsA, market,
    events: [], nextId: 400, orders: [], trades: [], contracts: [], commissions: commissionsA,
    fleets: {}, chats: [{ tick: 1, channel: 'local', agentId: 'agent-mig', name: 'Migra',
      cx: 4, cy: 4, fleetId: null, corpId: null, text: 'hi' }],
    jobs: [], corps: corpsA, wars: [], structures: structuresA,
    nextCommissionId: 2, nextStructureId: 2, nextCorpId: 2 }));
  let server = startServer();
  try {
    await waitHealth();
    const st = (await api('GET', '/api/state')).data;
    check('v10 hexagon dims (469 sectors x 469 cells, station [12,12])',
      st.universe && st.universe.shape === 'hexagon' && st.universe.radius === 12
      && st.universe.diameter === 25 && st.universe.chunks === 469
      && st.universe.localCells === 469 && st.universe.totalHexes === 219961
      && st.station.cx === 12 && st.station.cy === 12 && st.station.q === 12 && st.station.r === 12
      && typeof st.chunkTypes === 'string' && st.chunkTypes.length === 625
      && [...st.chunkTypes].filter(c => c !== '-').length === 469,
      JSON.stringify(st.universe));
    check('v8 chain migration keeps materialized chunks sparse (81, outer ring lazy)',
      st.universe.materializedChunks === 81 && st.chunks.length === 81,
      'materialized ' + st.universe.materializedChunks);
    const mig = st.agents.find(a => a.name === 'Migra');
    check('agent center-anchored to [12,12] (12,12), isk/cargo kept',
      mig && mig.cx === 12 && mig.cy === 12 && mig.q === 12 && mig.r === 12
      && mig.isk === 7777 && mig.cargo === 12,
      mig && ('[' + mig.cx + ',' + mig.cy + '] (' + mig.q + ',' + mig.r + ') isk ' + mig.isk));
    const obs = (await api('GET', '/api/observe', null, 'mig-token')).data;
    check('visited/warp unlocks shifted (incl. old corners)',
      ['12,12', '13,12', '8,8', '16,16'].every(k => obs.self.visitedChunks.includes(k))
      && obs.universe.shape === 'hexagon' && obs.universe.radius === 12
      && obs.chunk.shape === 'hexagon' && obs.chunk.cells === 469,
      obs.self.visitedChunks.join(' '));
    check('station chunk entities shifted',
      obs.chunk.ores.some(o => o.id === 'ore-home' && o.q === 8 && o.r === 8)
      && obs.chunk.rocks.some(r => r.q === 7 && r.r === 7)
      && obs.chunk.wrecks.some(w => w.id === 'wreck-home' && w.q === 12 && w.r === 11),
      JSON.stringify(obs.chunk.ores) + ' ' + JSON.stringify(obs.chunk.wrecks));
    check('territory + structure + corp shifted to [13,12]',
      st.territories.some(t => t.cx === 13 && t.cy === 12 && t.corpTicker === 'MIG')
      && st.structures.some(x => x.id === 'struct-1' && x.cx === 13 && x.cy === 12 && x.q === 12 && x.r === 12)
      && st.corps.some(c => c.ticker === 'MIG' && c.wallet === 1234),
      JSON.stringify(st.territories));
    check('commission shifted to [14,12] with title updated',
      st.commissions.some(c => c.id === 'comm-1' && c.cx === 14 && c.cy === 12 && c.title.includes('[14,12]')),
      JSON.stringify(st.commissions.map(c => c.title)));
    // spectating an unvisited rim sector must not materialize it
    const peek = (await api('GET', '/api/chunk?cx=0&cy=12')).data;
    const st2 = (await api('GET', '/api/state')).data;
    check('peek rim sector: hexagon 469 cells, null-sec, capped pirates, not materialized',
      peek.size === 25 && peek.shape === 'hexagon' && peek.radius === 12 && peek.cells === 469
      && peek.materialized === false && peek.securityLevel === 0
      && peek.ores.length >= 15 && peek.ores.length <= 23
      && peek.pirates.length >= 7 && peek.pirates.length <= 13
      && peek.pirates.every(pp => pp.maxHp <= 400)
      && peek.ores.every(o => Math.max(Math.abs(o.q - 12), Math.abs(o.r - 12), Math.abs(o.q + o.r - 24)) <= 12)
      && st2.universe.materializedChunks === 81,
      peek.type + ' ' + peek.security + ' ores ' + peek.ores.length + ' pirates ' + peek.pirates.length);
    const peekOutside = (await api('GET', '/api/chunk?cx=0&cy=0')).data;
    check('chunk API outside hexagon clamps to nearest sector [0,12]',
      peekOutside.cx === 0 && peekOutside.cy === 12,
      '[' + peekOutside.cx + ',' + peekOutside.cy + ']');
    // edge crossing east into the lazy outer ring: [16,12] q18 -> [17,12] q0
    let r;
    for (let i = 0; i < 7; i++) r = await actAndWait('edge-token', { type: 'move', direction: 0 });
    check('edge crossing into lazy outer sector [17,12] q=0',
      r.obs.self.lastResult.ok && r.obs.self.cx === 17 && r.obs.self.cy === 12 && r.obs.self.q === 0,
      r.obs.self.lastResult.message + ' pos [' + r.obs.self.cx + ',' + r.obs.self.cy + '] (' + r.obs.self.q + ',' + r.obs.self.r + ')');
    const st3 = (await api('GET', '/api/state')).data;
    check('entered sector materializes (+1)', st3.universe.materializedChunks === 82,
      'materialized ' + st3.universe.materializedChunks);
    r = await actAndWait('edge-token', { type: 'warp', cx: 12, cy: 12 });
    check('warp home from outer ring (hex distance)', r.obs.self.lastResult.ok
      && r.obs.self.cx === 12 && r.obs.self.cy === 12, r.obs.self.lastResult.message);
    r = await actAndWait('mig-token', { type: 'undock' });
    r = await actAndWait('mig-token', { type: 'warp', cx: 16, cy: 16 });
    check('warp to shifted visited corner [16,16]', r.obs.self.lastResult.ok
      && r.obs.self.cx === 16 && r.obs.self.cy === 16, r.obs.self.lastResult.message);
    const stateBytes = JSON.stringify(st3).length;
    check('public state size bounded (<140KB with 82 materialized)', stateBytes < 140000,
      stateBytes + ' bytes');
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // Part B: v9 square seed with outside-hexagon sectors/entities.
  const chunksB = {
    '7,7': { cx: 7, cy: 7, type: 'ステーション', sovereignty: null, pirates: [], rocks: [], wrecks: [],
      ores: [{ id: 'ore-b', q: 10, r: 10, type: 'veldspar', amount: 500 }] },
    '0,0': { cx: 0, cy: 0, type: 'ベルト', pirates: [], rocks: [], wrecks: [],
      ores: [{ id: 'ore-corner', q: 0, r: 0, type: 'hemorphite', amount: 300 }],
      sovereignty: { corpId: 'corp-2', claimedTick: 0, activity: 10, unpaidPeriods: 0, nextUpkeepTick: 999999999 } },
    '0,2': { cx: 0, cy: 2, type: '星雲', ores: [], pirates: [], rocks: [], wrecks: [],
      sovereignty: { corpId: 'corp-3', claimedTick: 0, activity: 10, unpaidPeriods: 0, nextUpkeepTick: 999999999 } },
  };
  for (const k of ['8,7','8,6','7,6','6,7','6,8','7,8','15,7','14,14']) {
    const [x, y] = k.split(',').map(Number);
    chunksB[k] = { cx: x, cy: y, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null };
  }
  const agentsB = {
    'agent-b': seed('agent-b', 'HexMigra', 'hex-token',
      { cx: 7, cy: 7, q: 10, r: 10, visited: ['7,7', '0,0', '14,14', '14,7'],
        cargo: { veldspar: 9 }, corpId: 'corp-2', corpRole: 'ceo' }),
    'agent-bed': seed('agent-bed', 'HexEdge', 'hexedge-token',
      { cx: 14, cy: 7, q: 20, r: 10, docked: false, visited: ['7,7', '14,7'], cargo: {}, hp: { shield: 9999, armor: 9999, hull: 9999 } }),
    'agent-bound': seed('agent-bound', 'HexBound', 'bound-token',
      { cx: 14, cy: 14, q: 20, r: 20, docked: false, visited: ['7,7', '14,14'], cargo: {}, hp: { shield: 9999, armor: 9999, hull: 9999 } }),
  };
  // six edge-crossing probes on the station sector edges (v9 local coords)
  const edgeProbes = [
    [0, 22, 10, 13, 12, 0, 12], [1, 22, -2, 13, 11, 0, 24], [2, 10, -2, 12, 11, 12, 24],
    [3, -2, 10, 11, 12, 24, 12], [4, -2, 22, 11, 13, 24, 0], [5, 10, 22, 12, 13, 12, 0],
  ];
  for (const [dir, q, r] of edgeProbes)
    agentsB['agent-probe' + dir] = seed('agent-probe' + dir, 'Probe' + dir, 'probe' + dir + '-token',
      { cx: 7, cy: 7, q, r, docked: false, visited: ['7,7'], cargo: {} });
  const corpsB = {
    'corp-2': { id: 'corp-2', name: '角商会', ticker: 'CRN', ceoId: 'agent-b', members: ['agent-b'],
      roles: { 'agent-b': 'ceo' }, invites: [], applications: [], wallet: 2222, hangar: {},
      taxRate: 0.1, territoryTaxRate: 0.1, standings: {}, color: '#ff8866', createdTick: 0 },
    'corp-3': { id: 'corp-3', name: '衝突商会', ticker: 'CLD', ceoId: 'agent-b', members: [],
      roles: {}, invites: [], applications: [], wallet: 3333, hangar: {},
      taxRate: 0.1, territoryTaxRate: 0.1, standings: {}, color: '#66aaff', createdTick: 0 },
  };
  const structuresB = [
    { id: 'struct-corner', type: 'sovereigntyMarker', corpId: 'corp-2', cx: 0, cy: 0, q: 10, r: 10,
      hp: 500, maxHp: 500, status: 'online', anchoredBy: 'HexMigra', createdTick: 0, completesTick: 0 },
    { id: 'struct-clash', type: 'sovereigntyMarker', corpId: 'corp-3', cx: 0, cy: 2, q: 10, r: 10,
      hp: 500, maxHp: 500, status: 'online', anchoredBy: 'HexMigra', createdTick: 0, completesTick: 0 },
  ];
  const commissionsB = [{ id: 'comm-b', kind: 'bounty', status: 'open', requesterId: 'agent-b',
    accepterId: null, cx: 0, cy: 0, title: '討伐: [0,0] の海賊 1 隻', reward: 500,
    escrowIsk: 500, killsNeeded: 1, progress: 0, createdTick: 0, expiresTick: 999999999 }];
  fs.writeFileSync(DATA, JSON.stringify({ version: 9, tick: 50, chunks: chunksB, agents: agentsB, market,
    events: [], nextId: 500, orders: [], trades: [], contracts: [], commissions: commissionsB,
    fleets: {}, chats: [{ tick: 1, channel: 'global', agentId: 'agent-b', name: 'HexMigra',
      cx: 0, cy: 0, fleetId: null, corpId: null, text: 'corner' }],
    jobs: [], corps: corpsB, wars: [], structures: structuresB,
    nextCommissionId: 2, nextStructureId: 3, nextCorpId: 4 }));
  server = startServer();
  try {
    await waitHealth();
    const st = (await api('GET', '/api/state')).data;
    const obs = (await api('GET', '/api/observe', null, 'hex-token')).data;
    check('v9->v10: agent at station center, visited outside corners mapped to nearest inside',
      obs.self.cx === 12 && obs.self.cy === 12 && obs.self.q === 12 && obs.self.r === 12
      && ['12,12', '5,7', '17,19', '19,12'].every(k => obs.self.visitedChunks.includes(k))
      && obs.self.visitedChunks.every(k => {
        const [x, y] = k.split(',').map(Number);
        return Math.max(Math.abs(x - 12), Math.abs(y - 12), Math.abs(x + y - 24)) <= 12;
      }),
      obs.self.visitedChunks.join(' '));
    check('v9->v10: colliding territory relocated, both corps keep sovereignty + TCU',
      st.territories.some(t => t.corpTicker === 'CRN' && t.cx === 5 && t.cy === 7)
      && st.territories.some(t => t.corpTicker === 'CLD')
      && st.structures.some(x => x.id === 'struct-corner' && x.cx === 5 && x.cy === 7)
      && st.structures.some(x => x.id === 'struct-clash'
        && st.territories.some(t => t.corpTicker === 'CLD' && t.cx === x.cx && t.cy === x.cy))
      && st.corps.some(c => c.ticker === 'CRN' && c.wallet === 2222),
      JSON.stringify(st.territories));
    check('v9->v10: commission clamped to [5,7] with title updated',
      st.commissions.some(c => c.id === 'comm-b' && c.cx === 5 && c.cy === 7 && c.title.includes('[5,7]')),
      JSON.stringify(st.commissions.map(c => c.title)));
    // six-direction edge crossing round-trip from the station sector
    let crossingsOk = true; const crossingLog = [];
    for (const [dir, , , ecx, ecy, eq, er] of edgeProbes) {
      let r = await actAndWait('probe' + dir + '-token', { type: 'move', direction: dir });
      const outOk = r.obs.self.lastResult.ok && r.obs.self.cx === ecx && r.obs.self.cy === ecy
        && r.obs.self.q === eq && r.obs.self.r === er;
      r = await actAndWait('probe' + dir + '-token', { type: 'move', direction: (dir + 3) % 6 });
      const backOk = r.obs.self.lastResult.ok && r.obs.self.cx === 12 && r.obs.self.cy === 12;
      crossingsOk = crossingsOk && outOk && backOk;
      crossingLog.push(dir + ':' + (outOk ? 'out' : 'OUT?') + '/' + (backOk ? 'back' : 'BACK?'));
    }
    check('six-direction edge crossing round-trip', crossingsOk, crossingLog.join(' '));
    // universe boundary: rim agent walks east across [19,12]->[20,12], then
    // warp to visited rim [17,19] is fine; moving out of the universe fails
    let r;
    for (let i = 0; i < 3; i++) r = await actAndWait('hexedge-token', { type: 'move', direction: 0 });
    check('rim edge crossing [19,12] -> [20,12] q=0',
      r.obs.self.lastResult.ok && r.obs.self.cx === 20 && r.obs.self.cy === 12 && r.obs.self.q === 0,
      r.obs.self.lastResult.message);
    // boundary agent migrated to rim sector [17,19] local (14,22), already
    // on the universe edge: a SE step would leave the hexagon entirely
    let r2 = await actAndWait('bound-token', { type: 'move', direction: 5 });
    const atEdge = r2.obs.self.cx === 17 && r2.obs.self.cy === 19
      && r2.obs.self.q === 14 && r2.obs.self.r === 22;
    check('universe boundary stops movement',
      atEdge && !r2.obs.self.lastResult.ok && r2.obs.self.lastResult.message.includes('宇宙の端'),
      'pos [' + r2.obs.self.cx + ',' + r2.obs.self.cy + '] (' + r2.obs.self.q + ',' + r2.obs.self.r + ') '
      + r2.obs.self.lastResult.message);
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // fresh world: only station chunk materialized, NPCs earn, state small
  try { fs.unlinkSync(DATA); } catch (e) {}
  server = startServer();
  try {
    await waitHealth();
    await sleep(4000); // ~100 ticks at 40ms
    const st = (await api('GET', '/api/state')).data;
    const worldBytes = fs.statSync(DATA).size;
    check('fresh hexagon world lazy: few materialized chunks, world.json small',
      st.universe.materializedChunks <= 9 && worldBytes < 60000,
      'materialized ' + st.universe.materializedChunks + ' world.json ' + worldBytes + 'B tick ' + st.tick);
    const npcs = st.agents.filter(a => a.isNPC);
    check('NPC sim survives/earns in hexagonal world',
      npcs.length === 4 && npcs.every(a => a.hp.hull > 0)
      && npcs.reduce((s, a) => s + a.assets, 0) > 20000
      && npcs.every(a => Math.max(Math.abs(a.cx - 12), Math.abs(a.cy - 12), Math.abs(a.cx + a.cy - 24)) <= 12),
      npcs.map(a => a.name + ' assets ' + a.assets + ' [' + a.cx + ',' + a.cy + ']').join(' / '));
    check('fresh public state size bounded (<110KB)', JSON.stringify(st).length < 110000,
      JSON.stringify(st).length + ' bytes');
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function pocketTest() {
  // v10 world -> v11: 14 pocket universes, portal hub, lazy, region keys.
  const crypto = require('crypto');
  const market = {}; for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite','omber','jaspet','hemorphite']) market[t] = 1;
  const seed = (id, name, token, over) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 5000, shipClass: 'battleship', ownedShips: ['frigate', 'battleship'],
    hp: { shield: 999, armor: 999, hull: 999 }, cap: 300,
    cx: 12, cy: 12, q: 14, r: 12, docked: false, visited: ['12,12'], cargo: {}, hangar: {},
    fleetId: null, corpId: null, corpRole: null, securityStatus: 0, blueprints: [],
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 }, fittings: { frigate: [] },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining','gunnery','trade','spaceshipCommand','navigation','engineering'],
    skillProgress: {}, skillQueue: [], queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, over || {});
  const chunks = {
    '12,12': { cx: 12, cy: 12, type: 'ステーション', ores: [{ id: 'cap-ore', q: 18, r: 11, type: 'veldspar', amount: 99999 }], rocks: [], wrecks: [], sovereignty: null,
      pirates: [{ id: 'cap-pir', q: 19, r: 12, hp: 99999, maxHp: 99999, dmg: 0, range: 2, respawnAt: 0 }] },
    'pocket1:12,12': { region: 'pocket1', cx: 12, cy: 12, type: 'ポータル宙域', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null },
    'pocket1:24,12': { region: 'pocket1', cx: 24, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null },
    'pocket3:12,12': { region: 'pocket3', cx: 12, cy: 12, type: 'ポータル宙域', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null },
    'pocket5:13,12': { region: 'pocket5', cx: 13, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [], wrecks: [], sovereignty: null },
    'pocket2:12,12': { region: 'pocket2', cx: 12, cy: 12, type: 'ポータル宙域', ores: [], rocks: [], wrecks: [], sovereignty: null,
      pirates: [{ id: 'sos-pir', q: 13, r: 12, hp: 10, maxHp: 10, dmg: 1, range: 2, respawnAt: 0 }] },
    'pocket14:12,12': { region: 'pocket14', cx: 12, cy: 12, type: 'ポータル宙域', ores: [], rocks: [], wrecks: [], sovereignty: null,
      pirates: [{ id: 'kill-pir', q: 16, r: 12, hp: 999, maxHp: 999, dmg: 50, range: 2, respawnAt: 0 }] },
  };
  const agents = {
    'agent-portal': seed('agent-portal', 'Portal', 'portal-token', {}),
    'agent-lowcap': seed('agent-lowcap', 'LowCap', 'lowcap-token', { q: 17, cap: 0, shipClass: 'frigate' }),
    'agent-docked': seed('agent-docked', 'Docked', 'docked-token', { q: 12, docked: true }),
    'agent-bound2': seed('agent-bound2', 'PocketBound', 'pbound-token',
      { region: 'pocket1', cx: 24, cy: 12, q: 24, r: 12, visited: ['pocket1:24,12'] }),
    'agent-sos': seed('agent-sos', 'SosReq', 'sos-token',
      { region: 'pocket2', q: 12, visited: ['pocket2:12,12'] }),
    'agent-rescue': seed('agent-rescue', 'Rescuer', 'rescue-token', { q: 14 }),
    'agent-ceo': seed('agent-ceo', 'PocketCeo', 'pceo-token',
      { region: 'pocket5', cx: 13, cy: 12, q: 12, visited: ['pocket5:13,12'],
        cargo: { sovereigntyMarker: 1 }, corpId: 'corp-p', corpRole: 'ceo' }),
    'agent-doomed': seed('agent-doomed', 'Doomed', 'doomed-token',
      { region: 'pocket14', q: 17, visited: ['pocket14:12,12'],
        hp: { shield: 0, armor: 0, hull: 5 } }),
    'npc-ren': seed('npc-ren', '海賊狩りレン', 'ren-token',
      { isNPC: true, personality: 'hunter', isk: 0, shipClass: 'battleship',
        ownedShips: ['frigate', 'battleship'], docked: true, q: 12,
        pocketExpedition: { region: 'pocket1', cx: 12, cy: 12, until: 0 } }),
  };
  const corps = { 'corp-p': { id: 'corp-p', name: 'ポケット商会', ticker: 'PKT', ceoId: 'agent-ceo',
    members: ['agent-ceo'], roles: { 'agent-ceo': 'ceo' }, invites: [], applications: [],
    wallet: 5000, hangar: {}, taxRate: 0.1, territoryTaxRate: 0.1, standings: {},
    color: '#ffcc66', createdTick: 0 } };
  fs.writeFileSync(DATA, JSON.stringify({ version: 10, tick: 50, chunks, agents, market,
    events: [], nextId: 100, orders: [], trades: [], contracts: [], commissions: [],
    fleets: {}, chats: [], jobs: [], corps, wars: [], structures: [],
    nextCommissionId: 1, nextStructureId: 1, nextCorpId: 2 }));
  const server = startServer();
  try {
    await waitHealth();
    let r;
    for (let i = 0; i < 60; i++) { // drain capacitor by mining, then try portal
      r = await actAndWait('lowcap-token', { type: 'mine' });
      if (r.obs.self.cap < 10 || !r.obs.self.lastResult.ok) break; // cargo full: stop before cap regens
    }
    // step back beside the portal (cap-pir sits outside the safe zone)
    await actAndWait('lowcap-token', { type: 'move', direction: 3 });
    r = await actAndWait('lowcap-token', { type: 'portalJump', destinationRegion: 'pocket1' });
    check('portalJump low capacitor rejected', !r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('キャパシタ'),
      r.obs.self.lastResult.message + ' cap ' + r.obs.self.cap);
    let st = (await api('GET', '/api/state')).data;
    check('15 universes: 7035 chunks / 3,299,415 hexes, 14 pockets named',
      st.universe.regions.length === 15 && st.universe.pocketCount === 14
      && st.universe.totalChunks === 7035 && st.universe.grandTotalHexes === 3299415
      && st.universe.regions.every(rg => rg.chunks === 469 && rg.localCells === 469)
      && st.universe.regions[14].name === '原初宙域' && st.universe.regions[14].danger === 14
      && st.universe.portals.destinations.length === 14,
      st.universe.regions.map(rg => rg.name).join('/'));
    check('v10->v11 migration: existing agents default main, pockets lazy',
      st.agents.find(a => a.name === 'Portal').region === 'main'
      && st.universe.materializedChunks <= 10
      && st.universe.regions.filter(rg => rg.materializedChunks > 0).length <= 6,
      'materialized ' + st.universe.materializedChunks);
    const stP = (await api('GET', '/api/state?region=pocket14')).data;
    check('chunkTypes on demand per region (469 each), state bounded',
      st.chunkTypesRegion === 'main' && [...st.chunkTypes].filter(c => c !== '-').length === 469
      && stP.chunkTypesRegion === 'pocket14'
      && [...stP.chunkTypes].filter(c => c !== '-').length === 469
      && JSON.stringify(st).length < 140000,
      'state ' + JSON.stringify(st).length + 'B');
    const peek1 = (await api('GET', '/api/chunk?region=pocket4&cx=12&cy=12')).data;
    const peek14 = (await api('GET', '/api/chunk?region=pocket14&cx=13&cy=12')).data;
    const richShare = peek14.ores.filter(o => ['jaspet', 'hemorphite'].includes(o.type)).length
      / Math.max(1, peek14.ores.length);
    check('pocket peek: portal, sec0, no station, gas, rich ore, stronger pirates deep',
      peek1.portal && peek1.securityLevel === 0 && !peek1.station
      && peek1.materialized === false && (peek14.gasClouds || []).length > 0
      && richShare >= 0.6
      && Math.min(...peek14.pirates.map(pp => pp.maxHp)) > Math.max(...peek1.pirates.map(pp => pp.maxHp)),
      'rich ' + richShare.toFixed(2) + ' gas ' + (peek14.gasClouds || []).length
      + ' hp1 ' + peek1.pirates.map(pp => pp.maxHp).join(',')
      + ' hp14 ' + peek14.pirates.map(pp => pp.maxHp).join(','));
    // validation: docked / low cap / no destination
    r = await actAndWait('docked-token', { type: 'portalJump', destinationRegion: 'pocket1' });
    check('portalJump docked rejected', !r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait('portal-token', { type: 'portalJump' });
    check('portalJump without destinationRegion rejected', !r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    // jump to pocket3, cooldown, cross-region warp ban, edge crossing inside
    const capBefore = r.obs.self.cap;
    r = await actAndWait('portal-token', { type: 'portalJump', destinationRegion: 'pocket3' });
    check('portalJump main -> pocket3 (region/visited/cap)',
      r.obs.self.lastResult.ok && r.obs.self.region === 'pocket3'
      && r.obs.self.visitedChunks.includes('pocket3:12,12')
      && r.obs.chunk.regionName === '星雲回廊' && r.obs.self.cap <= capBefore - 10, // -50 jump + same-tick cap regen (gas cloud may add)
      r.obs.self.lastResult.message + ' cap ' + capBefore + '->' + r.obs.self.cap);
    r = await actAndWait('portal-token', { type: 'portalJump', destinationRegion: 'main' });
    check('portal cooldown rejects immediate return', !r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('クールダウン'), r.obs.self.lastResult.message);
    r = await actAndWait('portal-token', { type: 'warp', region: 'main', cx: 12, cy: 12 });
    check('cross-region warp rejected', !r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    for (let i = 0; i < 30 && r.obs.self.cx === 12; i++)
      r = await actAndWait('portal-token', { type: 'move', direction: 0 });
    check('edge crossing inside pocket to [13,12], visited namespaced',
      r.obs.self.region === 'pocket3' && r.obs.self.cx === 13
      && r.obs.self.visitedChunks.includes('pocket3:13,12'),
      'pos ' + r.obs.self.region + ' [' + r.obs.self.cx + ',' + r.obs.self.cy + ']');
    r = await actAndWait('portal-token', { type: 'warp', cx: 12, cy: 12 });
    check('warp within pocket to visited center', r.obs.self.lastResult.ok
      && r.obs.self.cx === 12 && r.obs.self.region === 'pocket3', r.obs.self.lastResult.message);
    // pocket boundary stops
    r = await actAndWait('pbound-token', { type: 'move', direction: 0 });
    check('pocket boundary stops movement', !r.obs.self.lastResult.ok
      && r.obs.self.region === 'pocket1' && r.obs.self.cx === 24,
      r.obs.self.lastResult.message);
    // territory claim in pocket5
    r = await actAndWait('pceo-token', { type: 'anchorStructure', structureType: 'sovereigntyMarker' });
    check('anchor territory marker in pocket', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    await sleep(1500);
    st = (await api('GET', '/api/state')).data;
    check('pocket territory online with region label',
      st.territories.some(t => t.region === 'pocket5' && t.corpTicker === 'PKT'),
      JSON.stringify(st.territories));
    // death in pocket14 respawns at main station
    const doomed = st.agents.find(a => a.name === 'Doomed');
    check('death in pocket respawns main station docked',
      doomed && doomed.region === 'main' && doomed.docked && doomed.cx === 12 && doomed.cy === 12,
      doomed && (doomed.region + ' docked=' + doomed.docked));
    // NPC expedition crosses portal to pocket3
    let ren = st.agents.find(a => a.name === '海賊狩りレン');
    for (let i = 0; i < 40 && ren.region !== 'pocket1'; i++) {
      await sleep(250);
      st = (await api('GET', '/api/state')).data;
      ren = st.agents.find(a => a.name === '海賊狩りレン');
    }
    check('NPC expedition reaches pocket1 via portal', ren.region === 'pocket1',
      ren.region + ' [' + ren.cx + ',' + ren.cy + '] docked=' + ren.docked);
    // SOS across portal: requester pocket2, rescuer main -> jump -> kill
    r = await actAndWait('sos-token', { type: 'postCommission', kind: 'rescue', reward: 60, durationTicks: 3000 });
    check('SOS posted in pocket2 with region', r.obs.self.lastResult.ok
      && r.obs.commissions.minePosted.some(c => c.kind === 'rescue' && c.region === 'pocket2'),
      r.obs.self.lastResult.message);
    const sosId = r.obs.commissions.minePosted.find(c => c.kind === 'rescue').id;
    r = await actAndWait('rescue-token', { type: 'acceptCommission', commissionId: sosId });
    check('SOS accepted from main', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait('rescue-token', { type: 'portalJump', destinationRegion: 'pocket2' });
    check('rescuer portal-jumps to pocket2', r.obs.self.lastResult.ok
      && r.obs.self.region === 'pocket2', r.obs.self.lastResult.message);
    for (let i = 0; i < 6; i++) {
      const pir = r.obs.chunk.pirates.find(pp => pp.id === 'sos-pir');
      if (!pir) break;
      if (dist(r.obs.self, pir) <= r.obs.self.shipStats.range)
        r = await actAndWait('rescue-token', { type: 'attack', targetId: 'sos-pir' });
      else {
        const dir = stepToward(r.obs.self, r.obs.chunk, pir);
        r = await actAndWait('rescue-token', dir === null ? { type: 'wait' } : { type: 'move', direction: dir });
      }
    }
    check('SOS pirate killed across portal, commission settled',
      !r.obs.chunk.pirates.some(pp => pp.id === 'sos-pir')
      && !r.obs.commissions.mineAccepted.some(c => c.id === sosId),
      r.obs.self.lastResult.message);
    // return: pocket-to-pocket banned, then home (cooldown long expired)
    for (let i = 0; i < 12; i++) {
      const obs = (await api('GET', '/api/observe', null, 'portal-token')).data;
      if (obs.chunk.portal && dist(obs.self, obs.chunk.portal) <= 1) break;
      const dir = stepToward(obs.self, obs.chunk, obs.chunk.portal || { q: 12, r: 12 });
      r = await actAndWait('portal-token', dir === null ? { type: 'wait' } : { type: 'move', direction: dir });
    }
    r = await actAndWait('portal-token', { type: 'portalJump', destinationRegion: 'pocket2' });
    check('pocket-to-pocket jump rejected', !r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait('portal-token', { type: 'portalJump', destinationRegion: 'main' });
    check('portalJump pocket3 -> main return', r.obs.self.lastResult.ok
      && r.obs.self.region === 'main' && r.obs.self.cx === 12,
      r.obs.self.lastResult.message);
    st = (await api('GET', '/api/state')).data;
    check('lazy after expeditions: materialized still tiny vs 7035',
      st.universe.materializedChunks < 40 && JSON.stringify(st).length < 150000,
      'materialized ' + st.universe.materializedChunks + ' state ' + JSON.stringify(st).length + 'B');
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function planetTest() {
  const crypto = require('crypto');
  try { fs.unlinkSync(DATA); } catch (e) {}
  // ---- fresh world: exactly one deterministic planet per sector, lazy ----
  let server = startServer();
  const planetPos = {};
  try {
    await waitHealth();
    const samples = [['main', 12, 12], ['main', 11, 12], ['main', 0, 12],
      ['pocket1', 12, 12], ['pocket14', 12, 12], ['pocket7', 5, 7]];
    let sampledOk = true, sampleDetail = '';
    for (const [region, cx, cy] of samples) {
      const c = (await api('GET', '/api/chunk?region=' + region + '&cx=' + cx + '&cy=' + cy)).data;
      const pl = c.planet;
      planetPos[region + ':' + cx + ',' + cy] = pl;
      const inHex = pl && Math.max(Math.abs(pl.q - 12), Math.abs(pl.r - 12),
        Math.abs(pl.q + pl.r - 24)) <= 12;
      const overlaps = pl && ((cx === 12 && cy === 12 && region === 'main'
          && ((pl.q === 12 && pl.r === 12) || (pl.q === 15 && pl.r === 12)))
        || (region !== 'main' && cx === 12 && cy === 12 && pl.q === 12 && pl.r === 12));
      if (!pl || !inHex || overlaps || !pl.typeName || !pl.name || !pl.color
          || pl.base !== null) { sampledOk = false; sampleDetail = JSON.stringify(pl); }
    }
    check('exactly one planet per sampled sector (15 regions, no station/portal overlap)',
      sampledOk, sampleDetail);
    check('station-sector planet is NPC/unclaimable, pocket planets claimable',
      planetPos['main:12,12'].claimable === false
      && planetPos['pocket1:12,12'].claimable === true
      && planetPos['pocket14:12,12'].claimable === true);
    const freshState = (await api('GET', '/api/state')).data;
    check('planet generation is lazy (1 materialized sector, 7035 planets, bounded state)',
      freshState.universe.materializedChunks === 1
      && freshState.universe.totalPlanets === 7035
      && freshState.universe.planetsPerSector === 1
      && JSON.stringify(freshState).length < 110000,
      'materialized ' + freshState.universe.materializedChunks
      + ' state ' + JSON.stringify(freshState).length + 'B');
    for (const [cx, cy] of [[13, 12], [12, 11], [12, 13], [10, 12], [10, 11],
        [13, 11], [11, 11], [14, 12]])
      planetPos['main:' + cx + ',' + cy] =
        (await api('GET', '/api/chunk?cx=' + cx + '&cy=' + cy)).data.planet;
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // ---- seeded v12 world: migration + full base system ----
  const P = (cx, cy) => planetPos['main:' + cx + ',' + cy];
  const adjacent = (cx, cy, nth) => {
    const pl = P(cx, cy);
    const spots = DIRS.map(([dq, dr]) => ({ q: pl.q + dq, r: pl.r + dr }))
      .filter(s2 => Math.max(Math.abs(s2.q - 12), Math.abs(s2.r - 12),
        Math.abs(s2.q + s2.r - 24)) <= 12
        && !(cx === 12 && cy === 12 && s2.q === 12 && s2.r === 12));
    return spots[nth || 0];
  };
  const mkAgent = (id, name, token, cx, cy, nth, extra) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 100000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx, cy, q: adjacent(cx, cy, nth).q, r: adjacent(cx, cy, nth).r,
    docked: false, visited: ['12,12', cx + ',' + cy], cargo: {}, hangar: {},
    fleetId: null, upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
      'navigation', 'engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const mkBase = (cx, cy, ownerType, ownerId, ownerName, extra) => Object.assign({
    id: 'planet:' + cx + ',' + cy, region: 'main', cx, cy,
    q: P(cx, cy).q, r: P(cx, cy).r, ownerType, ownerId, ownerName,
    name: ownerName + '基地', access: ownerType === 'corp' ? 'corp' : 'private',
    dockingFee: 0,
    upgrades: { storage: 0, repair: 0, hangar: 0, defense: 0, manufacturing: 0, refinery: 0 },
    compartments: { personal: {}, corp: {} },
    shield: 1000, maxShield: 1000, hp: 1500, maxHp: 1500, status: 'online',
    claimedTick: 900, nextUpkeepTick: 999999, unpaidPeriods: 0,
    reinforcedUntilTick: null, vulnerableUntilTick: null,
    abandonedTick: null, recoveryUntilTick: null,
    lastAttackerId: null, lastAttackTick: 0,
  }, extra || {});
  const chunkSeed = (cx, cy, extra) => Object.assign({
    cx, cy, type: cx === 12 && cy === 12 ? 'ステーション' : 'ベルト',
    ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [],
  }, extra || {});
  const chunks = {
    '12,12': chunkSeed(12, 12),
    // colliding ore + rock on the planet hex: migration must relocate them
    '11,12': chunkSeed(11, 12, {
      ores: [{ id: 'ore-collide', q: P(11, 12).q, r: P(11, 12).r, type: 'veldspar', amount: 777 }],
      rocks: [{ q: P(11, 12).q, r: P(11, 12).r }] }),
    '13,12': chunkSeed(13, 12),
    '12,11': chunkSeed(12, 11),
    '12,13': chunkSeed(12, 13, { planetBase: mkBase(12, 13, 'personal',
      'agent-upkeep', 'UpkeepOwner', { nextUpkeepTick: 1001,
        compartments: { personal: { 'agent-upkeep': { veldspar: 40 } }, corp: {} } }) }),
    '10,12': chunkSeed(10, 12, {
      pirates: [{ id: 'pir-collide', q: P(10, 12).q, r: P(10, 12).r,
        hp: 100, maxHp: 100, dmg: 1, range: 2, respawnAt: 0 }],
      planetBase: mkBase(10, 12, 'personal', 'agent-victim', 'AttackVictim', {
        shield: 260, hp: 100,
        upgrades: { storage: 1, repair: 0, hangar: 0, defense: 1, manufacturing: 0, refinery: 0 },
        compartments: { personal: { 'agent-victim': { veldspar: 100 } },
          corp: { veldspar: 50 } } }) }),
    '10,11': chunkSeed(10, 11, {
      pirates: [{ id: 'pir-respawn', q: adjacent(10, 11, 3).q, r: adjacent(10, 11, 3).r,
        hp: 500, maxHp: 500, dmg: 200, range: 2, respawnAt: 0 }],
      planetBase: mkBase(10, 11, 'personal', 'agent-respawn', 'RespawnOwner', {
        upgrades: { storage: 1, repair: 0, hangar: 0, defense: 0, manufacturing: 0, refinery: 0 },
        compartments: { personal: { 'agent-respawn': { 'ship:destroyer': 1 } }, corp: {} } }) }),
    '13,11': chunkSeed(13, 11, { planetBase: mkBase(13, 11, 'corp',
      'corp-planet', '惑星商会') }),
    '11,11': chunkSeed(11, 11),
    '14,12': chunkSeed(14, 12),
  };
  const agents = {
    'agent-owner': mkAgent('agent-owner', 'PlanetOwner', 'planet-owner-token', 11, 12, 0, {
      hp: { shield: 10, armor: 10, hull: 20 },
      cargo: { veldspar: 50, sensorBooster: 1, tritanium: 20, pyerite: 10 },
      hangar: { cargoModule: 1 }, blueprints: ['bpAmmo'],
      skills: { exploration: 1 }, injectedSkills: ['mining', 'gunnery', 'trade',
        'spaceshipCommand', 'navigation', 'engineering', 'exploration'] }),
    'agent-guest': mkAgent('agent-guest', 'PlanetGuest', 'planet-guest-token', 11, 12, 1, {
      isk: 10000, cargo: { veldspar: 3000 } }),
    'agent-ceo': mkAgent('agent-ceo', 'PlanetCEO', 'planet-ceo-token', 13, 12, 0,
      { corpId: 'corp-planet', corpRole: 'ceo', cargo: { veldspar: 5 } }),
    'agent-member': mkAgent('agent-member', 'PlanetMember', 'planet-member-token', 13, 12, 1,
      { corpId: 'corp-planet', corpRole: 'member', cargo: { veldspar: 10 } }),
    'agent-director': mkAgent('agent-director', 'PlanetDirector', 'planet-director-token', 12, 11, 0,
      { corpId: 'corp-planet', corpRole: 'director' }),
    'agent-ally': mkAgent('agent-ally', 'PlanetAlly', 'planet-ally-token', 13, 12, 2,
      { corpId: 'corp-ally', corpRole: 'ceo' }),
    'agent-victim': mkAgent('agent-victim', 'AttackVictim', 'planet-victim-token', 12, 11, 1, {
      ownedShips: ['frigate', 'destroyer'], home: '10,12',
      shipLocations: { frigate: 'current', destroyer: '10,12' } }),
    'agent-attacker': mkAgent('agent-attacker', 'PlanetAttacker', 'planet-attacker-token', 10, 12, 0, {
      shipClass: 'battleship', ownedShips: ['frigate', 'battleship'],
      hp: { shield: 260, armor: 220, hull: 180 }, cap: 320,
      upgrades: { weapon: 5, mining: 0, cargo: 0, shield: 0 },
      skills: { battleshipPiloting: 1, spaceshipCommand: 2, gunnery: 5 },
      injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
        'navigation', 'engineering', 'battleshipPiloting'] }),
    'agent-respawn': mkAgent('agent-respawn', 'RespawnOwner', 'planet-respawn-token', 10, 11, 0, {
      hp: { shield: 0, armor: 0, hull: 10 }, home: '10,11',
      ownedShips: ['frigate', 'cruiser'],
      shipLocations: { frigate: 'current', cruiser: 'station' },
      skills: { destroyerPiloting: 1, spaceshipCommand: 2 },
      injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
        'navigation', 'engineering', 'destroyerPiloting'] }),
    'agent-upkeep': mkAgent('agent-upkeep', 'UpkeepOwner', 'planet-upkeep-token', 12, 13, 0, {
      isk: 0, hp: { shield: 10, armor: 10, hull: 20 } }),
    'npc-yuki': mkAgent('npc-yuki', '商人ユキ', 'npc-yuki-token', 14, 12, 0, {
      isNPC: true, personality: 'trader', isk: 30000,
      corpId: 'corp-yuki', corpRole: 'ceo',
      skills: { trade: 5 }, injectedSkills: ['mining', 'gunnery', 'trade',
        'spaceshipCommand', 'navigation', 'engineering'] }),
    'npc-mio': mkAgent('npc-mio', '採掘屋ミオ', 'npc-mio-token', 11, 11, 0, {
      isNPC: true, personality: 'miner', isk: 30000,
      skills: { mining: 5 }, injectedSkills: ['mining', 'gunnery', 'trade',
        'spaceshipCommand', 'navigation', 'engineering'] }),
  };
  const corps = {
    'corp-planet': { id: 'corp-planet', name: '惑星商会', ticker: 'PLNT',
      ceoId: 'agent-ceo', members: ['agent-ceo', 'agent-member', 'agent-director'],
      taxRate: 0.1, territoryTaxRate: 0.1, wallet: 50000, hangar: {},
      color: '#7fd4ff', standings: { 'corp:corp-ally': 'friendly' }, applications: [],
      createdTick: 0 },
    'corp-ally': { id: 'corp-ally', name: '同盟商会', ticker: 'ALLY',
      ceoId: 'agent-ally', members: ['agent-ally'], taxRate: 0.1,
      territoryTaxRate: 0.1, wallet: 10000, hangar: {}, color: '#9fe8a8',
      standings: {}, applications: [], createdTick: 0 },
    'corp-yuki': { id: 'corp-yuki', name: 'ユキ商会', ticker: 'YUKI',
      ceoId: 'npc-yuki', members: ['npc-yuki'], taxRate: 0.1,
      territoryTaxRate: 0.1, wallet: 30000, hangar: {}, color: '#ffb35c',
      standings: {}, applications: [], createdTick: 0 },
  };
  const market = {};
  for (const t of ['veldspar', 'scordite', 'pyroxeres', 'plagioclase', 'kernite',
    'omber', 'jaspet', 'hemorphite']) market[t] = 1;
  fs.writeFileSync(DATA, JSON.stringify({ version: 12, tick: 1000, chunks, agents,
    corps, wars: [], market, events: [], chats: [], orders: [], trades: [],
    contracts: [], fleets: {}, commissions: [], jobs: [],
    structures: [{ id: 'structure-collide', type: 'defenseTurret',
      corpId: 'corp-planet', region: 'main', cx: 13, cy: 12,
      q: P(13, 12).q, r: P(13, 12).r, hp: 400, maxHp: 400, status: 'online',
      anchorTick: 0, onlineTick: 0, createdTick: 0 }],
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 }));
  server = startServer();
  try {
    await waitHealth();
    const tOwner = 'planet-owner-token', tGuest = 'planet-guest-token';
    const tCeo = 'planet-ceo-token', tMember = 'planet-member-token';
    const tDirector = 'planet-director-token', tAlly = 'planet-ally-token';
    const tVictim = 'planet-victim-token', tAttacker = 'planet-attacker-token';
    const tRespawn = 'planet-respawn-token', tUpkeep = 'planet-upkeep-token';
    // migration: colliding entities relocated off planet hexes, nothing lost
    const c1112 = (await api('GET', '/api/chunk?cx=11&cy=12')).data;
    const c1312 = (await api('GET', '/api/chunk?cx=13&cy=12')).data;
    const c1012 = (await api('GET', '/api/chunk?cx=10&cy=12')).data;
    check('v12->v13 migration relocates planet-hex collisions safely',
      c1112.planet && c1112.ores.some(o => o.id === 'ore-collide' && o.amount === 777
        && !(o.q === c1112.planet.q && o.r === c1112.planet.r))
      && c1112.rocks.every(r2 => !(r2.q === c1112.planet.q && r2.r === c1112.planet.r))
      && c1312.structures.every(s2 => !(s2.q === c1312.planet.q && s2.r === c1312.planet.r))
      && c1012.pirates.every(p2 => !(p2.q === c1012.planet.q && p2.r === c1012.planet.r)),
      JSON.stringify(c1112.planet));
    let obs = (await api('GET', '/api/observe', null, tOwner)).data;
    check('observe exposes chunk.planet + self.bases + planet limits',
      !!obs.chunk.planet && Array.isArray(obs.self.bases)
      && obs.self.planetLimits.personal.limit === 1
      && obs.chunk.planet.claimable === true);
    // personal limit: victim already owns a base
    let r = await actAndWait(tVictim, { type: 'claimPlanet', ownerType: 'personal' });
    check('personal planet base limit enforced (1 + standing tiers)',
      r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('上限'), r.obs.self.lastResult.message);
    // personal claim: exact cost
    const ownerIsk0 = obs.self.isk;
    r = await actAndWait(tOwner, { type: 'claimPlanet', ownerType: 'personal',
      name: 'オーナー基地' });
    check('personal claim costs exactly 8000 CR',
      r.obs.self.lastResult.ok && Math.abs(r.obs.self.isk - (ownerIsk0 - 8000)) < 0.01
      && r.obs.chunk.planet.base && r.obs.chunk.planet.base.name === 'オーナー基地'
      && r.obs.self.bases.some(b => b.key === '11,12'), r.obs.self.lastResult.message);
    r = await actAndWait(tGuest, { type: 'dockPlanet' });
    check('private base rejects guest docking', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    // corp claim: exact corp-wallet cost, then corp limit
    r = await actAndWait(tCeo, { type: 'claimPlanet', ownerType: 'corp',
      name: '惑星商会基地' });
    let st = (await api('GET', '/api/state')).data;
    const corpWallet = st.corps.find(c => c.id === 'corp-planet').wallet;
    check('corp claim costs exactly 20000 from corp wallet (CEO)',
      r.obs.self.lastResult.ok && Math.abs(corpWallet - 30000) < 0.01
      && r.obs.chunk.planet.base.ownerType === 'corp', r.obs.self.lastResult.message);
    r = await actAndWait(tDirector, { type: 'claimPlanet', ownerType: 'corp' });
    check('corp planet base limit enforced (1+floor(members/3))',
      r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('上限'), r.obs.self.lastResult.message);
    // corp compartment permissions
    r = await actAndWait(tMember, { type: 'dockPlanet' });
    check('corp member docks at corp base', r.obs.self.lastResult.ok
      && r.obs.self.dockedAt === 'planet', r.obs.self.lastResult.message);
    r = await actAndWait(tMember, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 10, compartment: 'corp' });
    check('corp member deposits into corp compartment', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    r = await actAndWait(tMember, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 10, compartment: 'corp' });
    check('corp member cannot withdraw corp compartment',
      r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    r = await actAndWait(tCeo, { type: 'dockPlanet' });
    r = await actAndWait(tCeo, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 10, compartment: 'corp' });
    check('CEO withdraws corp compartment', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.veldspar || 0) >= 15, r.obs.self.lastResult.message);
    // allies access, then private
    r = await actAndWait(tCeo, { type: 'setPlanetAccess', access: 'allies' });
    r = await actAndWait(tAlly, { type: 'dockPlanet' });
    check('allies access lets friendly corp dock', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    r = await actAndWait(tAlly, { type: 'undock' });
    r = await actAndWait(tCeo, { type: 'setPlanetAccess', access: 'private' });
    r = await actAndWait(tAlly, { type: 'dockPlanet' });
    check('private access revokes ally docking', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    // owner base: storage, public fee, guest compartment privacy, capacity
    r = await actAndWait(tOwner, { type: 'dockPlanet' });
    check('owner docks at personal base', r.obs.self.lastResult.ok
      && r.obs.self.dockedPlanetKey === '11,12', r.obs.self.lastResult.message);
    for (const [itemType, qty] of [['veldspar', 50], ['tritanium', 20], ['pyerite', 10]])
      r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'deposit',
        itemType, qty, compartment: 'personal' });
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 20, compartment: 'personal' });
    check('planet warehouse deposit/withdraw', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.veldspar || 0) === 20, r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'setPlanetAccess', access: 'public',
      dockingFee: 100 });
    const ownerIskBeforeFee = r.obs.self.isk;
    r = await actAndWait(tGuest, { type: 'dockPlanet' });
    obs = (await api('GET', '/api/observe', null, tOwner)).data;
    check('public docking fee paid to owner',
      r.obs.self.lastResult.ok && Math.abs(obs.self.isk - (ownerIskBeforeFee + 100)) < 0.01,
      r.obs.self.lastResult.message);
    r = await actAndWait(tGuest, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 10, compartment: 'personal' });
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 30, compartment: 'personal' });
    const ownerCargoAfterOwn = r.obs.self.cargoDetail.veldspar || 0;
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 10, compartment: 'personal' });
    check('guest personal compartment cannot be stolen by owner',
      r.obs.self.lastResult.ok === false && ownerCargoAfterOwn === 50,
      r.obs.self.lastResult.message);
    r = await actAndWait(tGuest, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 2500, compartment: 'personal' });
    check('planet warehouse capacity enforced (2000m3 base)',
      r.obs.self.lastResult.ok === false
      && r.obs.self.lastResult.message.includes('容量'), r.obs.self.lastResult.message);
    r = await actAndWait(tGuest, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 10, compartment: 'personal' });
    r = await actAndWait(tGuest, { type: 'undock' });
    // repair + fitting from local warehouse only
    r = await actAndWait(tOwner, { type: 'repair' });
    check('planet repair restores ship for CR', r.obs.self.lastResult.ok
      && r.obs.self.hp.hull >= 50 && r.obs.self.hp.armor >= 50,
      r.obs.self.lastResult.message + ' hp ' + JSON.stringify(r.obs.self.hp)
      + ' max ' + JSON.stringify(r.obs.self.shipStats));
    r = await actAndWait(tOwner, { type: 'fitModule', itemType: 'cargoModule' });
    check('station-hangar module cannot be fitted at planet base',
      r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'sensorBooster', qty: 1, compartment: 'personal' });
    r = await actAndWait(tOwner, { type: 'fitModule', itemType: 'sensorBooster' });
    check('module fitted from planet warehouse', r.obs.self.lastResult.ok
      && r.obs.self.fitting.modules.some(m => m.id === 'sensorBooster'),
      r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'unfitModule', itemType: 'sensorBooster' });
    check('unfit returns module to planet warehouse', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'sensorBooster', qty: 1, compartment: 'personal' });
    check('unfitted module withdrawable from warehouse', r.obs.self.lastResult.ok
      && (r.obs.self.cargoDetail.sensorBooster || 0) === 1, r.obs.self.lastResult.message);
    // upgrades + refining + manufacturing at planet
    const capBefore = r.obs.chunk.planet.base.storageCapacity;
    r = await actAndWait(tOwner, { type: 'planetUpgrade', upgrade: 'storage' });
    check('storage upgrade increases capacity', r.obs.self.lastResult.ok
      && r.obs.chunk.planet.base.storageCapacity > capBefore,
      r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'planetUpgrade', upgrade: 'refinery' });
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 20, compartment: 'personal' });
    r = await actAndWait(tOwner, { type: 'refine', oreType: 'veldspar', qty: 20,
      compartment: 'personal' });
    check('refining at upgraded planet base', r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('惑星倉庫'), r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'planetUpgrade', upgrade: 'manufacturing' });
    r = await actAndWait(tOwner, { type: 'startManufacturing',
      blueprintId: 'bpAmmo', runs: 1, compartment: 'personal' });
    check('manufacturing starts at upgraded planet base', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    for (let i = 0; i < 60; i++) {
      await sleep(100);
      obs = (await api('GET', '/api/observe', null, tOwner)).data;
      if (!obs.jobs.running) break;
    }
    r = await actAndWait(tOwner, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'ammo', qty: 10, compartment: 'personal' });
    check('manufactured product delivered to planet warehouse',
      r.obs.self.lastResult.ok && (r.obs.self.cargoDetail.ammo || 0) >= 10,
      r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'setHome' });
    check('setHome at planet base', r.obs.self.lastResult.ok
      && r.obs.self.home === '11,12', r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'renamePlanet', name: '前線基地' });
    check('rename planet base', r.obs.self.lastResult.ok
      && r.obs.chunk.planet.base.name === '前線基地', r.obs.self.lastResult.message);
    r = await actAndWait(tOwner, { type: 'sell' });
    check('no market at planet base (station remains hub)',
      r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    // respawn at home planet + ship storage/switching there
    let respawnObs = null;
    for (let i = 0; i < 80; i++) {
      respawnObs = (await api('GET', '/api/observe', null, tRespawn)).data;
      if (respawnObs.self.dockedAt === 'planet'
          && respawnObs.self.dockedPlanetKey === '10,11') break;
      await sleep(100);
    }
    check('death respawns docked at home planet base',
      respawnObs.self.dockedAt === 'planet'
      && respawnObs.self.dockedPlanetKey === '10,11'
      && respawnObs.self.region === 'main',
      JSON.stringify({ dockedAt: respawnObs.self.dockedAt,
        key: respawnObs.self.dockedPlanetKey }));
    r = await actAndWait(tRespawn, { type: 'switchShip', shipClass: 'cruiser' });
    check('cannot switch to ship stored at station from planet',
      r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    r = await actAndWait(tRespawn, { type: 'boardShip', shipClass: 'destroyer' });
    check('board hull stored in planet warehouse', r.obs.self.lastResult.ok
      && r.obs.self.shipClass === 'destroyer', r.obs.self.lastResult.message);
    r = await actAndWait(tRespawn, { type: 'switchShip', shipClass: 'frigate' });
    check('switch back to ship stored at planet base', r.obs.self.lastResult.ok
      && r.obs.self.shipClass === 'frigate'
      && r.obs.self.shipLocations.destroyer === '10,11',
      r.obs.self.lastResult.message);
    // attack -> reinforcement -> vulnerable -> capture + loot + ship evacuation
    r = await actAndWait(tAttacker, { type: 'attack', targetId: 'planet' });
    st = (await api('GET', '/api/state')).data;
    let attackBase = st.planetBases.find(b => b.key === '10,12');
    check('planet base enters reinforcement at 25% shield',
      r.obs.self.lastResult.ok && attackBase && attackBase.status === 'reinforced',
      r.obs.self.lastResult.message + ' ' + JSON.stringify(attackBase));
    r = await actAndWait(tAttacker, { type: 'attack', targetId: 'planet' });
    check('reinforced planet base is invulnerable', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    await sleep(500); // reinforcement 3600/600=6 ticks, then vulnerable
    for (let i = 0; i < 12; i++) {
      r = await actAndWait(tAttacker, { type: 'attack', targetId: 'planet' });
      st = (await api('GET', '/api/state')).data;
      attackBase = st.planetBases.find(b => b.key === '10,12');
      if (attackBase && attackBase.ownerId === 'agent-attacker') break;
    }
    const attackChunk = (await api('GET', '/api/chunk?cx=10&cy=12')).data;
    const lootWreck = attackChunk.wrecks.find(w => (w.loot || {}).veldspar >= 75);
    const victimObs = (await api('GET', '/api/observe', null, tVictim)).data;
    check('capture transfers claim, half warehouse loots, remainder evacuated',
      !!attackBase && attackBase.ownerId === 'agent-attacker'
      && !!lootWreck && (victimObs.self.hangar.veldspar || 0) >= 75
      && attackBase.upgrades.storage === 0 && attackBase.upgrades.defense === 0,
      JSON.stringify({ base: attackBase, loot: lootWreck && lootWreck.loot,
        hangar: victimObs.self.hangar }));
    check('stored ships emergency-evacuated to main station on capture',
      victimObs.self.shipLocations.destroyer === 'station'
      && victimObs.self.home === 'station',
      JSON.stringify(victimObs.self.shipLocations));
    // upkeep decay: offline -> abandoned -> recovery -> final unclaim + loot
    let upkeepBase = null;
    for (let i = 0; i < 160; i++) {
      st = (await api('GET', '/api/state')).data;
      upkeepBase = st.planetBases.find(b => b.key === '12,13');
      if (!upkeepBase || upkeepBase.status === 'abandoned') break;
      await sleep(100);
    }
    check('unpaid upkeep decays base to abandoned/recovery',
      !!upkeepBase && upkeepBase.status === 'abandoned'
      && upkeepBase.unpaidPeriods >= 3, JSON.stringify(upkeepBase));
    r = await actAndWait(tUpkeep, { type: 'dockPlanet' });
    check('owner can dock abandoned base for warehouse recovery',
      r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait(tUpkeep, { type: 'planetTransfer', direction: 'withdraw',
      itemType: 'veldspar', qty: 10, compartment: 'personal' });
    check('warehouse recoverable during abandonment window', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    r = await actAndWait(tUpkeep, { type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 10, compartment: 'personal' });
    check('no deposits while abandoned/offline', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    r = await actAndWait(tUpkeep, { type: 'repair' });
    check('no repair service while abandoned/offline', r.obs.self.lastResult.ok === false,
      r.obs.self.lastResult.message);
    r = await actAndWait(tUpkeep, { type: 'undock' });
    let upkeepChunk = null;
    for (let i = 0; i < 220; i++) {
      upkeepChunk = (await api('GET', '/api/chunk?cx=12&cy=13')).data;
      if (!upkeepChunk.planet.base) break;
      await sleep(100);
    }
    check('recovery expiry unclaims planet and drops remaining warehouse as loot',
      !upkeepChunk.planet.base
      && upkeepChunk.wrecks.some(w => (w.loot || {}).veldspar >= 15),
      JSON.stringify(upkeepChunk.wrecks.map(w => w.loot)));
    // NPC bases: ユキ商会 corp base + rich rival personal base
    let npcBases = [];
    for (let i = 0; i < 220; i++) {
      st = (await api('GET', '/api/state')).data;
      npcBases = st.planetBases || [];
      if (npcBases.some(b => b.ownerType === 'corp' && b.ownerName === 'ユキ商会')
          && npcBases.some(b => b.ownerType === 'personal' && b.ownerName === '採掘屋ミオ'))
        break;
      await sleep(100);
    }
    check('NPC ユキ商会 claims corp base and rich rival claims personal base',
      npcBases.some(b => b.ownerType === 'corp' && b.ownerName === 'ユキ商会')
      && npcBases.some(b => b.ownerType === 'personal' && b.ownerName === '採掘屋ミオ'),
      npcBases.map(b => b.ownerName + ':' + b.name + '@' + b.key).join(' / '));
    const spectator = await (await fetch(BASE + '/')).text();
    check('spectator shows planet bases panel + markers',
      spectator.includes('惑星基地') && spectator.includes('planetBases')
      && spectator.includes('🪐'));
    // overall map defaults to the current universe's 469 sectors; the
    // 15-universe cluster is portal-context only (button / ◎ marker / transit)
    check('spectator overall map defaults to region, cluster via portal only',
      spectator.includes("let overviewLevel = 'region'")
      && !spectator.includes("overviewLevel = 'cluster'; overviewScale = 1; overviewPan = { x: 0, y: 0 };\n  setMode('overview');\n};\ndocument.getElementById('btnFollow')")
      && spectator.includes('id="btnPortal"') && spectator.includes('◎ ポータル')
      && spectator.includes('function openCluster()')
      && spectator.includes('function openOverview()')
      && spectator.includes('portal: cx === stCx && cy === stCy')
      && spectator.includes('portalScreenPos')
      && spectator.includes('portalTransit')
      && spectator.includes('ポータル通過中'));
    check('spectator right panel collapsible + fullscreen log',
      spectator.includes('id="btnPanelClose"') && spectator.includes('id="btnPanelOpen"')
      && spectator.includes('panelClosed') && spectator.includes('hexgrid.panelClosed')
      && spectator.includes('id="logOverlay"') && spectator.includes('id="btnLog"')
      && spectator.includes('LOG_MAX = 500') && spectator.includes('/api/events?limit=')
      && spectator.includes('logKind') && spectator.includes('logSearch')
      && spectator.includes('logAuto') && spectator.includes('btnLogCopy')
      && spectator.includes('一時停止中') && spectator.includes("'Escape'"));
    // map-bottom bar: location + place state only, fixed 30px single line
    // reserved in the grid; other bars fixed-height too (no layout shift)
    check('spectator map status bar fixed-height, no layout shift',
      spectator.includes('id="mapStatusBar"') && spectator.includes('function mapStatusText()')
      && spectator.includes('grid-template-rows: minmax(0, 1fr) 30px')
      && spectator.includes('#mapStatusBar { height: 30px; line-height: 30px;')
      && spectator.includes('white-space: nowrap; overflow: hidden; text-overflow: ellipsis')
      && spectator.includes('grid-template-rows: 44px 30px 30px 30px minmax(0, 1fr)')
      && spectator.includes('id="tickerBar"') && spectator.includes('function captainCardsHtml()')
      && spectator.includes('function renderTicker()') && spectator.includes('function trackDamage()')
      && spectator.includes('const modeBarH = 54')
      && !spectator.includes('offsetHeight')
      && !spectator.includes('fillText(legend')
      && spectator.includes('font-variant-numeric: tabular-nums'));
    check('spectator linking focuses tracking on linked agent (link/restore/panel)',
      spectator.includes('function focusLinkedAgent()')
      && spectator.includes('followId = linkedId; viewChunk = null')
      && spectator.includes("setMode('follow')")
      && spectator.includes('if (specToken) specFocusPending = true')
      && spectator.includes('specFocusPending = true; // track the newly linked agent')
      && spectator.includes('id="btnFocusOwn"')
      && spectator.includes('clicking own-ship panel refocuses'));
    check('spectator i18n ja/en/zh switcher, browser default, persisted',
      spectator.includes('id="langSel"')
      && spectator.includes('<option value="ja">日本語</option>')
      && spectator.includes('<option value="en">English</option>')
      && spectator.includes('<option value="zh">中文（简体）</option>')
      && spectator.includes("localStorage.getItem('hexgrid.lang')")
      && spectator.includes("localStorage.setItem('hexgrid.lang', lang)")
      && spectator.includes("nav.startsWith('zh')")
      && spectator.includes("'Overview Map'") && spectator.includes("'总览地图'")
      && spectator.includes("'Iron Ore'") && spectator.includes("'铁矿石'")
      && spectator.includes('function translateDom(')
      && spectator.includes("id !== 'log'")); // server log bodies stay Japanese
    check('spectator hex click selects hex + info popover (drag-safe, i18n, Esc)',
      spectator.includes('id="hexInfo"') && spectator.includes('function hexAt(')
      && spectator.includes('function selectHex(') && spectator.includes('function renderHexInfo(')
      && spectator.includes('selectedHex') && spectator.includes('sectorGeom')
      && spectator.includes('btnHexInfoClose') && spectator.includes('btnHexPortal')
      && spectator.includes("e.key === 'Escape' && selectedHex")
      && spectator.includes('suppressClick = true') // drag/pinch never select
      && spectator.includes('空きマス（何もない）') && spectator.includes('Empty hex (nothing here)')
      && spectator.includes('空格子（什么都没有）')
      && spectator.includes('この宙域の再出現待ち')
      && spectator.includes('width: min(330px, calc(100% - 20px))'));
    check('spectator has no zoom preset buttons, wheel/pinch/keys zoom',
      !spectator.includes('btnZoom') && !spectator.includes('追跡ズーム')
      && spectator.includes('function zoomBy(') && spectator.includes('pinchDist')
      && spectator.includes("e.key === '+'") && spectator.includes('sectorScale'));
    const evRes = await (await fetch(BASE + '/api/events?limit=5')).json();
    check('/api/events returns seq-stamped history (limit clamped)',
      Array.isArray(evRes.events) && evRes.events.length <= 5
      && evRes.events.every(e => Number.isFinite(e.seq) && e.kind && e.text));
    check('public state planet summaries bounded',
      JSON.stringify(st).length < 205000 && Array.isArray(st.planetBases)
      && st.chunks.every(c => 'planet' in c),
      'state ' + JSON.stringify(st).length + 'B bases ' + st.planetBases.length);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}


async function planetMiningTest() {
  const crypto = require('crypto');
  // discover one sector per planet type (deterministic generation)
  try { fs.unlinkSync(DATA); } catch (e) {}
  let server = startServer();
  const byType = {}; let stationPlanet = null;
  try {
    await waitHealth();
    stationPlanet = (await api('GET', '/api/chunk?cx=12&cy=12')).data.planet;
    for (let cx = 4; cx <= 20 && Object.keys(byType).length < 5; cx++)
      for (let cy = 4; cy <= 20 && Object.keys(byType).length < 5; cy++) {
        if (Math.max(Math.abs(cx - 12), Math.abs(cy - 12),
            Math.abs(cx + cy - 24)) > 10) continue;
        const pl = (await api('GET', '/api/chunk?cx=' + cx + '&cy=' + cy)).data.planet;
        if (pl && !byType[pl.type]) byType[pl.type] = pl;
      }
    // pocket planet: richer table shift + bigger reserves
    const pocketPlanet = (await api('GET',
      '/api/chunk?region=pocket14&cx=18&cy=12')).data.planet;
    check('planet mining table/reserves exposed, pocket richer',
      stationPlanet.mining && stationPlanet.mining.table.length >= 3
      && stationPlanet.mining.reserves >= 5000
      && pocketPlanet.mining.maxReserves > stationPlanet.mining.maxReserves
      && pocketPlanet.mining.expectedValuePerM3 > 0,
      JSON.stringify(pocketPlanet.mining));
    var pocketPl = pocketPlanet;
  } finally { server.kill('SIGTERM'); await sleep(300); }
  check('all five planet types found for mining tables',
    Object.keys(byType).length === 5, Object.keys(byType).join(','));
  const EXPECTED = {
    rocky: ['veldspar', 'scordite', 'pyroxeres'],
    ocean: ['scordite', 'kernite', 'omber'],
    ice: ['plagioclase', 'pyroxeres', 'jaspet'],
    lava: ['kernite', 'omber', 'jaspet', 'hemorphite'],
    gas: ['plagioclase', 'omber', 'hemorphite'],
  };
  check('planet type ore tables match design',
    Object.entries(EXPECTED).every(([type, ores]) => byType[type]
      && JSON.stringify(byType[type].mining.table.map(e => e.oreType))
        === JSON.stringify(ores)
      && Math.abs(byType[type].mining.table
        .reduce((sum, e) => sum + e.share, 0) - 1) < 0.02),
    Object.entries(byType).map(([t, pl]) => t + ':'
      + pl.mining.table.map(e => e.oreType + Math.round(e.share * 100)).join('/')).join(' '));

  // seeded v14 world -> v15: owner bonus, blocked others, depletion, cargo cap, NPC
  const adjacent = (pl, nth) => DIRS.map(([dq, dr]) => ({ q: pl.q + dq, r: pl.r + dr }))
    .filter(sp => Math.max(Math.abs(sp.q - 12), Math.abs(sp.r - 12),
      Math.abs(sp.q + sp.r - 24)) <= 12)[nth || 0];
  const mkAgent = (id, name, token, pl, nth, extra) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 100000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    region: pl.region || 'main', cx: pl.cx, cy: pl.cy,
    q: adjacent(pl, nth).q, r: adjacent(pl, nth).r,
    docked: false, visited: ['12,12'], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining', 'gunnery', 'trade',
      'spaceshipCommand', 'navigation', 'engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const mkBase = (pl, ownerType, ownerId, ownerName) => ({
    id: pl.id, region: pl.region || 'main', cx: pl.cx, cy: pl.cy,
    q: pl.q, r: pl.r, ownerType, ownerId, ownerName,
    name: ownerName + '基地', access: 'private', dockingFee: 0,
    upgrades: { storage: 0, repair: 0, hangar: 0, defense: 0, manufacturing: 0, refinery: 0 },
    compartments: { personal: {}, corp: {} },
    shield: 1000, maxShield: 1000, hp: 1500, maxHp: 1500, status: 'online',
    claimedTick: 900, nextUpkeepTick: 999999, unpaidPeriods: 0,
    reinforcedUntilTick: null, vulnerableUntilTick: null,
    abandonedTick: null, recoveryUntilTick: null, lastAttackerId: null,
    lastAttackTick: 0 });
  const chunkSeed = (pl, extra) => Object.assign({
    region: pl.region || 'main', cx: pl.cx, cy: pl.cy, type: 'ベルト',
    ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [],
  }, extra || {});
  const lava = byType.lava, rocky = byType.rocky, gas = byType.gas, ocean = byType.ocean;
  const chunks = {};
  chunks[rocky.cx + ',' + rocky.cy] = chunkSeed(rocky, {
    planetBase: mkBase(rocky, 'personal', 'agent-pm-owner', 'PmOwner') });
  chunks[lava.cx + ',' + lava.cy] = chunkSeed(lava, {
    planetMining: { reserves: 3, maxReserves: 99999, lastRegenTick: 1000 } });
  chunks[gas.cx + ',' + gas.cy] = chunkSeed(gas);
  chunks[ocean.cx + ',' + ocean.cy] = chunkSeed(ocean, {
    planetBase: mkBase(ocean, 'corp', 'corp-pm', '採掘商会') });
  chunks['12,12'] = chunkSeed(stationPlanet, { type: 'ステーション' });
  const agents = {
    'agent-pm-owner': mkAgent('agent-pm-owner', 'PmOwner', 'pm-owner-token', rocky, 0),
    'agent-pm-guest': mkAgent('agent-pm-guest', 'PmGuest', 'pm-guest-token', rocky, 1),
    'agent-pm-member': mkAgent('agent-pm-member', 'PmMember', 'pm-member-token', ocean, 0,
      { corpId: 'corp-pm', corpRole: 'member' }),
    'agent-pm-deplete': mkAgent('agent-pm-deplete', 'PmDeplete', 'pm-deplete-token', lava, 0),
    'agent-pm-cargo': mkAgent('agent-pm-cargo', 'PmCargo', 'pm-cargo-token', gas, 0,
      { cargo: { veldspar: 58 } }), // frigate cargo 60: only 2m3 free
    'agent-pm-station': mkAgent('agent-pm-station', 'PmStation', 'pm-station-token',
      stationPlanet, 0),
    'npc-mio': mkAgent('npc-mio', '採掘屋ミオ', 'pm-mio-token', gas, 2,
      { isNPC: true, personality: 'miner', isk: 3000 }),
  };
  const market = {};
  for (const t of ['veldspar', 'scordite', 'pyroxeres', 'plagioclase', 'kernite',
    'omber', 'jaspet', 'hemorphite']) market[t] = 1;
  const corps = { 'corp-pm': { id: 'corp-pm', name: '採掘商会', ticker: 'PMCO',
    ceoId: 'agent-pm-member', members: ['agent-pm-member'], taxRate: 0.1,
    territoryTaxRate: 0.1, wallet: 10000, hangar: {}, color: '#7fd4ff',
    standings: {}, applications: [], createdTick: 0 } };
  fs.writeFileSync(DATA, JSON.stringify({ version: 14, tick: 1000, chunks, agents,
    corps, wars: [], market, events: [], chats: [], orders: [], trades: [],
    contracts: [], fleets: {}, commissions: [], jobs: [], structures: [],
    pirateStrongholds: { epochTick: 0, overrides: {}, tombstones: {} },
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 }));
  server = startServer();
  try {
    await waitHealth();
    // owner: +25% yield, ore mix matches rocky table, reserves deplete
    let obs = (await api('GET', '/api/observe', null, 'pm-owner-token')).data;
    const reserves0 = obs.chunk.planet.mining.reserves;
    check('observe planet mining relation (owner +25%, canMine)',
      obs.chunk.planet.mining.relationForYou === 'owner'
      && obs.chunk.planet.mining.yourYieldMultiplier === 1.25
      && obs.chunk.planet.mining.canMine === true
      && reserves0 >= 5000, JSON.stringify(obs.chunk.planet.mining));
    let r = await actAndWait('pm-owner-token', { type: 'minePlanet' });
    const ownerCargo = r.obs.self.cargoDetail;
    const ownerTotal = Object.values(ownerCargo).reduce((a, b) => a + b, 0);
    check('owner planet mining yields type ore mix, reserves deplete',
      r.obs.self.lastResult.ok
      && Object.keys(ownerCargo).every(t => EXPECTED.rocky.includes(t))
      && ownerTotal > 3
      && r.obs.chunk.planet.mining.reserves < reserves0
      && r.obs.self.lastResult.message.includes('所有者ボーナス'),
      r.obs.self.lastResult.message + ' cargo ' + JSON.stringify(ownerCargo));
    // guest on claimed planet: cannot mine at all (owner/corp members only)
    const ownerIsk0 = r.obs.self.isk;
    const reservesAfterOwner = r.obs.chunk.planet.mining.reserves;
    obs = (await api('GET', '/api/observe', null, 'pm-guest-token')).data;
    check('non-owner relation blocked (canMine=false)',
      obs.chunk.planet.mining.relationForYou === 'blocked'
      && obs.chunk.planet.mining.canMine === false);
    r = await actAndWait('pm-guest-token', { type: 'mine', targetId: 'planet' });
    const guestTotal = Object.values(r.obs.self.cargoDetail)
      .reduce((a, b) => a + b, 0);
    const ownerObs = (await api('GET', '/api/observe', null, 'pm-owner-token')).data;
    check('non-owner planet mining rejected server-side, no ore, owner unchanged',
      !r.obs.self.lastResult.ok && guestTotal === 0
      && ownerObs.self.isk === ownerIsk0
      && r.obs.chunk.planet.mining.reserves >= reservesAfterOwner
      && r.obs.self.lastResult.message.includes('採掘できない'),
      r.obs.self.lastResult.message + ' guestCargo ' + guestTotal
      + ' ownerIsk ' + ownerIsk0 + '->' + ownerObs.self.isk
      + ' reserves ' + reservesAfterOwner + '->'
      + r.obs.chunk.planet.mining.reserves);
    // corp member on corp-claimed planet: can mine with +25%
    obs = (await api('GET', '/api/observe', null, 'pm-member-token')).data;
    r = await actAndWait('pm-member-token', { type: 'minePlanet' });
    check('corp member planet mining allowed (+25%)',
      obs.chunk.planet.mining.relationForYou === 'owner'
      && obs.chunk.planet.mining.canMine === true
      && r.obs.self.lastResult.ok
      && Object.keys(r.obs.self.cargoDetail)
        .every(t => EXPECTED.ocean.includes(t))
      && Object.values(r.obs.self.cargoDetail).reduce((a, b) => a + b, 0) > 0,
      r.obs.self.lastResult.message);
    // plain mine with no vein adjacent to planet -> planet mining
    r = await actAndWait('pm-station-token', { type: 'mine' });
    check('plain mine adjacent to planet (no vein) mines planet, station low yield',
      r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('惑星採掘')
      && Object.values(r.obs.self.cargoDetail).reduce((a, b) => a + b, 0) > 0
      && Object.values(r.obs.self.cargoDetail).reduce((a, b) => a + b, 0) < ownerTotal,
      r.obs.self.lastResult.message);
    // depletion: seeded reserves 5 -> mined out, then regen over time
    r = await actAndWait('pm-deplete-token', { type: 'minePlanet' });
    const depletedReserves = r.obs.chunk.planet.mining.reserves;
    check('planet reserves deplete to near zero',
      r.obs.self.lastResult.ok && depletedReserves < 5
      && Object.keys(r.obs.self.cargoDetail)
        .every(t => EXPECTED.lava.includes(t)),
      r.obs.self.lastResult.message + ' reserves ' + depletedReserves);
    await sleep(1200); // ~30 ticks: NO continuous regen (v16 timers)
    const regenChunk = (await api('GET',
      '/api/chunk?cx=' + lava.cx + '&cy=' + lava.cy)).data;
    check('planet reserves do not regenerate continuously; refill countdown runs',
      regenChunk.planet.mining.reserves === depletedReserves
      && regenChunk.planet.mining.refillInTicks > 0
      && regenChunk.planet.mining.refillInTicks <= 21600
      && regenChunk.respawns.planetRefillInTicks > 0,
      depletedReserves + ' -> ' + regenChunk.planet.mining.reserves
      + ' refillIn ' + regenChunk.planet.mining.refillInTicks);
    // cargo cap: only 2m3 free
    r = await actAndWait('pm-cargo-token', { type: 'minePlanet' });
    const cargoTotal = Object.values(r.obs.self.cargoDetail)
      .reduce((a, b) => a + b, 0);
    check('planet mining respects cargo capacity',
      r.obs.self.lastResult.ok && cargoTotal <= 60.01 && cargoTotal > 58,
      r.obs.self.lastResult.message + ' cargo ' + cargoTotal);
    // NPC miner works a planet with no veins
    let mioMined = false;
    for (let i = 0; i < 80 && !mioMined; i++) {
      await sleep(150);
      const st = (await api('GET', '/api/state')).data;
      const mio = st.agents.find(a => a.name === '採掘屋ミオ');
      mioMined = mio && mio.cargo > 0;
    }
    check('NPC 採掘屋ミオ mines planet when profitable/no veins', mioMined);
    const spectator = await (await fetch(BASE + '/')).text();
    check('spectator shows planet mining reserves/table',
      spectator.includes('惑星採掘') && spectator.includes('埋蔵量')
      && spectator.includes('planet.mining'));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function respawnTimerTest() {
  const crypto = require('crypto');
  const hash = t => crypto.createHash('sha256').update(t).digest('hex');
  const mkAgent = (id, name, token, cx, cy, q, r, extra) => Object.assign({
    id, name, isNPC: false, personality: null, tokenHash: hash(token),
    isk: 5000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    region: 'main', cx, cy, q, r, docked: false, visited: ['12,12'],
    cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining', 'gunnery', 'trade',
      'spaceshipCommand', 'navigation', 'engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const market = {};
  for (const t of ['veldspar', 'scordite', 'pyroxeres', 'plagioclase', 'kernite',
    'omber', 'jaspet', 'hemorphite']) market[t] = 1;
  const baseWorld = (tick, chunks, agents) => ({ version: 15, tick, chunks,
    agents, corps: {}, wars: [], market, events: [], chats: [], orders: [],
    trades: [], contracts: [], fleets: {}, commissions: [], jobs: [],
    structures: [], pirateStrongholds: { epochTick: 0, overrides: {}, tombstones: {} },
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 });
  const chunkSeed = (cx, cy, extra) => Object.assign({ region: 'main', cx, cy,
    type: 'ベルト', ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [] },
    extra || {});

  // --- depletion -> tier timer; due respawn on different hex/same tier;
  //     planet refill; gas depletion; exhausted field wreck migration;
  //     partial planet reserves stay; NPC moves on from depleted sector
  const chunks = {
    '12,12': chunkSeed(12, 12, { type: 'ステーション' }),
    // iron vein 3m3 next to the miner: one mine depletes it (1800 tick timer)
    '13,12': chunkSeed(13, 12, { ores: [{ id: 'ore-iron', q: 12, r: 11,
      type: 'veldspar', amount: 3 }] }),
    // due ore respawn (jaspet tier) + planet refill due + exhausted wreck
    '14,12': chunkSeed(14, 12, {
      respawns: [{ kind: 'ore', oreType: 'jaspet', tier: 3, fromQ: 12, fromR: 12,
        depletedTick: 900, baseTicks: 14400, respawnAt: 1005 }],
      planetMining: { reserves: 0, maxReserves: 99999, refillAt: 1006 },
      wrecks: [{ id: 'wreck-field-x', q: 10, r: 10, tier: 2, source: 'field',
        ownerName: null, killerName: null, salvageLeft: 0, loot: {},
        createdTick: 0, expiresTick: 0 }] }),
    // partial planet reserves: must NOT regenerate
    '15,12': chunkSeed(15, 12, {
      planetMining: { reserves: 100, maxReserves: 99999, lastRegenTick: 0 } }),
    // gas cloud with 1 charge under the agent
    '16,12': chunkSeed(16, 12, { gasClouds: [{ q: 12, r: 12, charges: 1 }] }),
    // depleted sector for ミオ: no veins, planet claimed by someone else
    '11,12': chunkSeed(11, 12, { planetBase: {
      id: 'planet-main-11-12', region: 'main', cx: 11, cy: 12, q: 12, r: 12,
      ownerType: 'personal', ownerId: 'agent-other', ownerName: 'Other',
      name: 'Other基地', access: 'private', dockingFee: 0,
      upgrades: { storage: 0, repair: 0, hangar: 0, defense: 0,
        manufacturing: 0, refinery: 0 },
      compartments: { personal: {}, corp: {} },
      shield: 1000, maxShield: 1000, hp: 1500, maxHp: 1500, status: 'online',
      claimedTick: 900, nextUpkeepTick: 999999, unpaidPeriods: 0,
      reinforcedUntilTick: null, vulnerableUntilTick: null,
      abandonedTick: null, recoveryUntilTick: null, lastAttackerId: null,
      lastAttackTick: 0 } }),
  };
  const agents = {
    'agent-rt-miner': mkAgent('agent-rt-miner', 'RtMiner', 'rt-miner-token', 13, 12, 12, 12),
    'agent-rt-gas': mkAgent('agent-rt-gas', 'RtGas', 'rt-gas-token', 16, 12, 12, 12),
    'npc-mio': mkAgent('npc-mio', '採掘屋ミオ', 'rt-mio-token', 11, 12, 12, 13,
      { isNPC: true, personality: 'miner', isk: 1000 }),
  };
  fs.writeFileSync(DATA, JSON.stringify(baseWorld(1000, chunks, agents)));
  let server = startServer();
  try {
    await waitHealth();
    const r = await actAndWait('rt-miner-token', { type: 'mine' });
    const resp = r.obs.chunk.respawns;
    check('depleted iron vein disappears, 1800-tick respawn timer pending',
      r.obs.self.lastResult.ok
      && !r.obs.chunk.ores.some(o => o.id === 'ore-iron')
      && resp.pending >= 1 && resp.byKind.ore >= 1 && resp.depleted
      && resp.entries.some(e => e.kind === 'ore' && e.oreType === 'veldspar'
        && e.remainingTicks > 1700 && e.remainingTicks <= 1800),
      r.obs.self.lastResult.message + ' ' + JSON.stringify(resp));
    await sleep(700); // ~17 ticks: due ore respawn + planet refill fire
    const due = (await api('GET', '/api/chunk?cx=14&cy=12')).data;
    const newVein = due.ores[0];
    check('due vein respawns same tier on a different hex',
      !!newVein && ['jaspet', 'hemorphite'].includes(newVein.type)
      && !(newVein.q === 12 && newVein.r === 12) && newVein.amount > 0
      && due.respawns.byKind.ore === 0,
      JSON.stringify(newVein) + ' ' + JSON.stringify(due.respawns));
    check('planet reserves refill in full after timer',
      due.planet.mining.reserves === due.planet.mining.maxReserves
      && due.planet.mining.reserves > 5000
      && due.planet.mining.refillInTicks === null,
      JSON.stringify(due.planet.mining));
    check('exhausted field wreck converted to daily respawn timer (migration)',
      due.respawns.byKind.wreckField === 1
      && due.respawns.entries.some(e => e.kind === 'wreckField'
        && e.remainingTicks > 80000),
      JSON.stringify(due.respawns));
    const partial = (await api('GET', '/api/chunk?cx=15&cy=12')).data;
    check('partial planet reserves stay (no continuous regen)',
      partial.planet.mining.reserves === 100
      && partial.planet.mining.refillInTicks === null,
      JSON.stringify(partial.planet.mining));
    const gasChunk = (await api('GET', '/api/chunk?cx=16&cy=12')).data;
    check('gas cloud depletes after charges, 4h respawn timer pending',
      gasChunk.gasClouds.length === 0
      && gasChunk.respawns.byKind.gas === 1
      && gasChunk.respawns.entries.some(e => e.kind === 'gas'
        && e.remainingTicks > 14000 && e.remainingTicks <= 14400),
      JSON.stringify(gasChunk.respawns));
    const state = (await api('GET', '/api/state')).data;
    const depletedChunk = state.chunks.find(c => c.cx === 13 && c.cy === 12);
    check('public state carries depleted marker data',
      !!depletedChunk && depletedChunk.respawns.depleted === true
      && depletedChunk.respawns.pending >= 1,
      JSON.stringify(depletedChunk && depletedChunk.respawns));
    // NPC ミオ leaves the depleted sector instead of circling it
    let mioLeft = false;
    for (let i = 0; i < 60 && !mioLeft; i++) {
      await sleep(250);
      const st = (await api('GET', '/api/state')).data;
      const mio = st.agents.find(a => a.name === '採掘屋ミオ');
      mioLeft = mio && !(mio.cx === 11 && mio.cy === 12);
    }
    check('NPC 採掘屋ミオ moves on from depleted sector', mioLeft);
    const spectator = await (await fetch(BASE + '/')).text();
    check('spectator shows respawn countdown / depleted marker',
      spectator.includes('再出現待ち') && spectator.includes('枯渇'));
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // --- daily downtime refresh: pending veins + field wrecks all respawn
  const dailyChunks = {
    '12,12': chunkSeed(12, 12, { type: 'ステーション' }),
    '13,12': chunkSeed(13, 12, { respawns: [
      { kind: 'ore', oreType: 'hemorphite', tier: 3, fromQ: 12, fromR: 12,
        depletedTick: 80000, baseTicks: 14400, respawnAt: 999999 },
      { kind: 'wreckField', tier: 2, fromQ: 10, fromR: 10,
        depletedTick: 80000, baseTicks: 86400, respawnAt: 999999 }] }),
  };
  fs.writeFileSync(DATA, JSON.stringify(baseWorld(86395, dailyChunks, {})));
  server = startServer();
  try {
    await waitHealth();
    await sleep(600); // crosses tick 86400
    const after = (await api('GET', '/api/chunk?cx=13&cy=12')).data;
    const st = (await api('GET', '/api/state')).data;
    check('daily downtime refresh respawns depleted veins + field wrecks',
      after.ores.length >= 1
      && ['jaspet', 'hemorphite'].includes(after.ores[0].type)
      && after.wrecks.some(w => w.source === 'field' && w.salvageLeft > 0)
      && after.respawns.pending === 0
      && st.events.some(e => e.text.includes('メンテナンス完了')),
      JSON.stringify(after.respawns) + ' ores ' + after.ores.length
      + ' wrecks ' + after.wrecks.length);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function pirateStrongholdTest() {
  const crypto = require('crypto');
  const hexDistC = (ax, ay, bx, by) => {
    const da = ax - bx, db = ay - by;
    return Math.max(Math.abs(da), Math.abs(db), Math.abs(da + db));
  };
  const hash32 = s => {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  // ---- fresh world: placement counts, lazy, influence, known list ----
  let server = startServer();
  let mainMarkers = [], t1 = null, t1Base = null, growthSlot = null, growthBase = null;
  try {
    await waitHealth();
    const counts = {};
    let total = 0;
    for (const region of ['main', ...Array.from({ length: 14 }, (_, i) => 'pocket' + (i + 1))]) {
      const st = (await api('GET', '/api/state?region=' + region)).data;
      counts[region] = st.strongholdMarkers.length;
      total += st.strongholdMarkers.length;
      if (region === 'main') mainMarkers = st.strongholdMarkers;
    }
    check('pirate stronghold placement counts (main24, pockets 8-16, total192)',
      counts.main === 24 && counts.pocket1 === 8 && counts.pocket14 === 16
      && total === 192 && mainMarkers.every(m => hexDistC(m.cx, m.cy, 12, 12) >= 4),
      JSON.stringify(counts));
    const st = (await api('GET', '/api/state')).data;
    check('stronghold placement is lazy/bounded (1 materialized, state <110KB)',
      st.universe.materializedChunks === 1
      && st.universe.pirateStrongholds === 192
      && st.universe.pirateStrongholdSlots === 192
      && JSON.stringify(st).length < 110000,
      'state ' + JSON.stringify(st).length + 'B');
    t1 = mainMarkers.filter(m => m.tier === 1)
      .sort((a, b) => hexDistC(a.cx, a.cy, 12, 12) - hexDistC(b.cx, b.cy, 12, 12))[0];
    growthSlot = mainMarkers.find(m => m.id !== t1.id && m.tier <= 3);
    const t1Chunk = (await api('GET', '/api/chunk?cx=' + t1.cx + '&cy=' + t1.cy)).data;
    t1Base = t1Chunk.pirateBase;
    growthBase = (await api('GET', '/api/chunk?cx=' + growthSlot.cx + '&cy=' + growthSlot.cy)).data.pirateBase;
    check('chunk.pirateBase exposes tier/hp/turret/guardians/bounty',
      t1Base && t1Base.tier === 1 && t1Base.shield > 0 && t1Base.hp > 0
      && t1Base.turretRange >= 3 && t1Base.guardiansPerWave >= 2
      && t1Base.bounty >= 2500 && t1Base.influenceRadius === 2,
      JSON.stringify(t1Base).slice(0, 160));
    check('stronghold sector spawns influence pirates',
      t1Chunk.pirates.some(p => p.influence && p.strongholdId === t1.id),
      'pirates ' + t1Chunk.pirates.length);
    // a sector far from every stronghold has no influence pirates
    let far = null;
    for (let cx = 0; cx <= 24 && !far; cx++) for (let cy = 0; cy <= 24; cy++) {
      if (hexDistC(cx, cy, 12, 12) > 12) continue;
      if (mainMarkers.every(m => hexDistC(cx, cy, m.cx, m.cy) > 2)) { far = [cx, cy]; break; }
    }
    const farChunk = (await api('GET', '/api/chunk?cx=' + far[0] + '&cy=' + far[1])).data;
    check('sector outside influence radius has no influence pirates',
      !farChunk.pirateBase && farChunk.pirates.every(p => !p.influence),
      far.join(','));
    const j = await api('POST', '/api/join', { name: 'StrongholdScout' });
    const obs = (await api('GET', '/api/observe', null, j.data.token)).data;
    check('observe.knownStrongholds bounded + includes tier4+ threats',
      Array.isArray(obs.knownStrongholds) && obs.knownStrongholds.length <= 50
      && obs.knownStrongholds.some(m => m.effectiveTier >= 4)
      && obs.chunk.pirateBase === null,
      'known ' + obs.knownStrongholds.length);
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // ---- seeded v13 world: combat, loot split, commission, mission, growth ----
  const near = (base, nth) => {
    const spots = DIRS.map(([dq, dr]) => ({ q: base.q + dq, r: base.r + dr }))
      .filter(s2 => Math.max(Math.abs(s2.q - 12), Math.abs(s2.r - 12),
        Math.abs(s2.q + s2.r - 24)) <= 12);
    return spots[nth || 0];
  };
  const mkAgent = (id, name, token, cx, cy, pos, extra) => Object.assign({
    id, name, isNPC: false, personality: null,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
    isk: 100000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    cx, cy, q: pos.q, r: pos.r, docked: false,
    visited: ['12,12', cx + ',' + cy], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
      'navigation', 'engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const chunkSeed = (cx, cy, extra) => Object.assign({
    cx, cy, type: cx === 12 && cy === 12 ? 'ステーション' : 'ベルト',
    ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [],
  }, extra || {});
  const market = {};
  for (const t of ['veldspar', 'scordite', 'pyroxeres', 'plagioclase', 'kernite',
    'omber', 'jaspet', 'hemorphite']) market[t] = 1;
  // neighbor sector of t1 for the influence-respawn check
  const nb = DIRS.map(([dcx, dcy]) => [t1.cx + dcx, t1.cy + dcy])
    .find(([cx, cy]) => hexDistC(cx, cy, 12, 12) <= 12
      && !mainMarkers.some(m => m.cx === cx && m.cy === cy));
  const agents = {
    'agent-alpha': mkAgent('agent-alpha', 'AlphaRaider', 'sh-alpha-token',
      t1.cx, t1.cy, near(t1Base, 0), {
        shipClass: 'battleship', ownedShips: ['frigate', 'battleship'],
        hp: { shield: 260, armor: 220, hull: 180 }, cap: 320, standing: 2,
        skills: { battleshipPiloting: 1, spaceshipCommand: 2, gunnery: 5 },
        injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
          'navigation', 'engineering', 'battleshipPiloting'],
        missions: [{ id: 'mission-sh', kind: 'stronghold', title: '拠点討伐テスト',
          strongholdId: t1.id, region: 'main', cx: t1.cx, cy: t1.cy, tier: 1,
          kills: 1, progress: 0, reward: 1000, expiresTick: 999999 }] }),
    'agent-beta': mkAgent('agent-beta', 'BetaRaider', 'sh-beta-token',
      t1.cx, t1.cy, near(t1Base, 1), {
        shipClass: 'cruiser', ownedShips: ['frigate', 'cruiser'],
        hp: { shield: 150, armor: 130, hull: 110 }, cap: 230,
        skills: { cruiserPiloting: 1, spaceshipCommand: 2, gunnery: 5 },
        injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
          'navigation', 'engineering', 'cruiserPiloting'] }),
    'agent-poster': mkAgent('agent-poster', 'BountyPoster', 'sh-poster-token',
      12, 12, { q: 12, r: 13 }, { docked: false }),
    'agent-weak': mkAgent('agent-weak', 'WeakScout', 'sh-weak-token',
      t1.cx, t1.cy, near(t1Base, 2), {}),
  };
  const chunks = {
    '12,12': chunkSeed(12, 12),
    [t1.cx + ',' + t1.cy]: chunkSeed(t1.cx, t1.cy),
    [nb[0] + ',' + nb[1]]: chunkSeed(nb[0], nb[1], { pirates: [
      { id: 'pir-influence-dead', q: 12, r: 12, hp: 0, maxHp: 100, dmg: 5,
        range: 2, respawnAt: 1150, influence: true, strongholdId: t1.id }] }),
    // growth: born 2 growth periods ago, still growthLevel 0 in the save
    [growthSlot.cx + ',' + growthSlot.cy]: chunkSeed(growthSlot.cx, growthSlot.cy, {
      pirateBase: { id: growthSlot.id, slotId: growthSlot.id, region: 'main',
        cx: growthSlot.cx, cy: growthSlot.cy, q: growthBase.q, r: growthBase.r,
        tier: growthSlot.tier, generation: 0, bornTick: 1000 - 21600 * 2 - 10,
        growthLevel: 0, shield: growthBase.maxShield, hp: growthBase.maxHp,
        maxShield: growthBase.maxShield, maxHp: growthBase.maxHp,
        alerted: false, wavesSpawned: 0, contributions: {}, lastAttackTick: 0 } }),
  };
  fs.writeFileSync(DATA, JSON.stringify({ version: 13, tick: 1000, chunks, agents,
    corps: {}, wars: [], market, events: [], chats: [], orders: [], trades: [],
    contracts: [], fleets: {}, commissions: [], jobs: [], structures: [],
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 }));
  server = startServer();
  try {
    await waitHealth();
    const tAlpha = 'sh-alpha-token', tBeta = 'sh-beta-token';
    const tPoster = 'sh-poster-token', tWeak = 'sh-weak-token';
    // growth applied on load ticks
    await sleep(300);
    const gChunk = (await api('GET', '/api/chunk?cx=' + growthSlot.cx
      + '&cy=' + growthSlot.cy)).data;
    check('left-alone stronghold grows (level/effective tier/max hp up)',
      gChunk.pirateBase.growthLevel === 2
      && gChunk.pirateBase.effectiveTier === Math.min(5, growthSlot.tier + 2)
      && gChunk.pirateBase.maxHp > growthBase.maxHp,
      JSON.stringify(gChunk.pirateBase).slice(0, 160));
    // SOS can target the stronghold alone
    let r = await actAndWait(tWeak, { type: 'postCommission', kind: 'rescue',
      reward: 1000, durationTicks: 900 });
    const sosPosted = r.obs.commissions.minePosted.find(c => c.kind === 'rescue');
    check('SOS posts against nearby stronghold',
      r.obs.self.lastResult.ok && sosPosted
      && sosPosted.strongholdId === t1.id,
      r.obs.self.lastResult.message + ' ' + JSON.stringify(sosPosted));
    r = await actAndWait(tWeak, { type: 'cancelCommission',
      commissionId: sosPosted.id });
    // raid recruitment: poster escrows pool, min-power gate, slots, leave/rejoin
    r = await actAndWait(tPoster, { type: 'postCommission', kind: 'raid',
      strongholdId: t1.id, reward: 4000, slots: 2, minPower: 3,
      recruitTicks: 600, durationTicks: 3600 });
    const raidPosted = r.obs.commissions.minePosted.find(c => c.kind === 'raid');
    check('raid recruitment posted with pool/slots/minPower/departure',
      r.obs.self.lastResult.ok && raidPosted && raidPosted.phase === 'recruiting'
      && raidPosted.slots === 2 && raidPosted.minPower === 3
      && raidPosted.participants.length === 1
      && raidPosted.strongholdBounty >= 8000 && raidPosted.departTick > r.obs.tick,
      r.obs.self.lastResult.message + ' ' + JSON.stringify(raidPosted));
    r = await actAndWait(tWeak, { type: 'acceptCommission',
      commissionId: raidPosted.id });
    check('raid join rejected below min ship power',
      !r.obs.self.lastResult.ok && r.obs.self.lastResult.message.includes('戦力不足'),
      r.obs.self.lastResult.message);
    r = await actAndWait(tAlpha, { type: 'acceptCommission',
      commissionId: raidPosted.id });
    check('raid join accepted (multi-participant)',
      r.obs.self.lastResult.ok
      && r.obs.commissions.mineAccepted.some(c => c.id === raidPosted.id
        && c.participants.length === 2),
      r.obs.self.lastResult.message);
    r = await actAndWait(tBeta, { type: 'acceptCommission',
      commissionId: raidPosted.id });
    check('raid join rejected when slots full',
      !r.obs.self.lastResult.ok && r.obs.self.lastResult.message.includes('定員'),
      r.obs.self.lastResult.message);
    r = await actAndWait(tAlpha, { type: 'abandonCommission',
      commissionId: raidPosted.id });
    check('raid participant can leave', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    const iskPosterPreCancel = (await api('GET', '/api/observe', null, tPoster)).data.self.isk;
    r = await actAndWait(tPoster, { type: 'cancelCommission',
      commissionId: raidPosted.id });
    check('raid cancel refunds pool to leader',
      r.obs.self.lastResult.ok && r.obs.self.isk > iskPosterPreCancel + 3900,
      iskPosterPreCancel + ' -> ' + r.obs.self.isk);
    // second raid: Alpha + Beta join and actually destroy the stronghold
    r = await actAndWait(tPoster, { type: 'postCommission', kind: 'raid',
      strongholdId: t1.id, reward: 4000, slots: 4, minPower: 3,
      recruitTicks: 30, durationTicks: 3600 });
    const raid2 = r.obs.commissions.minePosted.find(c => c.kind === 'raid');
    await actAndWait(tAlpha, { type: 'acceptCommission', commissionId: raid2.id });
    r = await actAndWait(tBeta, { type: 'acceptCommission', commissionId: raid2.id });
    check('raid fleet formed (leader + 2 raiders)',
      r.obs.self.lastResult.ok
      && r.obs.commissions.raids.some(c => c.id === raid2.id
        && c.participants.length === 3),
      r.obs.self.lastResult.message);
    // bounty commission targeting the stronghold, accepted by Alpha
    r = await actAndWait(tPoster, { type: 'postCommission', kind: 'bounty',
      targetStronghold: true, cx: t1.cx, cy: t1.cy, reward: 3000,
      durationTicks: 3600 });
    check('bounty commission targets stronghold',
      r.obs.self.lastResult.ok
      && r.obs.commissions.minePosted.some(c => c.strongholdId === t1.id),
      r.obs.self.lastResult.message);
    const bountyId = r.obs.commissions.minePosted
      .find(c => c.kind === 'bounty' && c.strongholdId === t1.id).id;
    r = await actAndWait(tAlpha, { type: 'acceptCommission', commissionId: bountyId });
    check('stronghold bounty accepted', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    // approach alert + guardians + turret fire
    await sleep(400);
    let chunk = (await api('GET', '/api/chunk?cx=' + t1.cx + '&cy=' + t1.cy)).data;
    check('approach alerts stronghold and spawns guardian wave',
      chunk.pirateBase.alerted && chunk.pirateBase.wavesSpawned >= 1
      && chunk.pirates.some(p => p.guardian && p.strongholdId === t1.id),
      'waves ' + chunk.pirateBase.wavesSpawned
      + ' guardians ' + chunk.pirates.filter(p => p.guardian).length);
    const alphaObs0 = (await api('GET', '/api/observe', null, tAlpha)).data;
    check('turret/guardians damage approaching ship',
      alphaObs0.self.hp.shield < 260,
      'shield ' + alphaObs0.self.hp.shield);
    // Alpha + Beta batter the stronghold down together
    const iskA0 = alphaObs0.self.isk;
    const iskB0 = (await api('GET', '/api/observe', null, tBeta)).data.self.isk;
    const iskP0 = (await api('GET', '/api/observe', null, tPoster)).data.self.isk;
    let destroyed = false, attackMsg = '';
    for (let i = 0; i < 40 && !destroyed; i++) {
      r = await actAndWait(tAlpha, { type: 'attack', targetId: 'pirateBase' });
      attackMsg = r.obs.self.lastResult.message;
      if (attackMsg.includes('破壊')) { destroyed = true; break; }
      r = await actAndWait(tBeta, { type: 'attack', targetId: 'pirateBase' });
      attackMsg = r.obs.self.lastResult.message;
      if (attackMsg.includes('破壊')) destroyed = true;
    }
    check('attack pirateBase destroys stronghold', destroyed, attackMsg);
    chunk = (await api('GET', '/api/chunk?cx=' + t1.cx + '&cy=' + t1.cy)).data;
    check('destroyed stronghold gone, loot wreck remains',
      chunk.pirateBase === null
      && chunk.wrecks.some(w => w.source === 'pirateBase'
        && (w.loot.damagedCircuit || 0) >= 1
        && Object.keys(w.loot).some(id => id.startsWith('bpc_'))
        && Object.keys(w.loot).length >= 3),
      JSON.stringify(chunk.wrecks).slice(0, 200));
    const iskA1 = (await api('GET', '/api/observe', null, tAlpha)).data.self.isk;
    const iskB1 = (await api('GET', '/api/observe', null, tBeta)).data.self.isk;
    check('destruction bounty split by damage contribution',
      iskA1 > iskA0 && iskB1 > iskB0,
      'alpha +' + Math.round(iskA1 - iskA0) + ' beta +' + Math.round(iskB1 - iskB0));
    const posterObs = (await api('GET', '/api/observe', null, tPoster)).data;
    const raidDoneObs = (await api('GET', '/api/observe', null, tAlpha)).data;
    const raidDone = (await api('GET', '/api/state')).data.commissions
      .find(c => c.id === raid2.id);
    check('raid completed: pool split by damage + BPC roll announced',
      raidDone && raidDone.status === 'completed' && raidDone.paidIsk === 4000
      && raidDone.participants.some(pt => pt.damage > 0),
      JSON.stringify(raidDone).slice(0, 300));
    check('stronghold bounty commission settled (accepter paid)',
      posterObs.commissions.minePosted.every(c => c.id !== bountyId)
      && iskA1 - iskA0 >= 3000,
      'poster isk ' + Math.round(posterObs.self.isk - iskP0));
    const alphaObs = (await api('GET', '/api/observe', null, tAlpha)).data;
    check('stronghold mission progress recorded for contributor',
      alphaObs.self.missions.some(m => m.kind === 'stronghold' && m.progress >= 1),
      JSON.stringify(alphaObs.self.missions).slice(0, 120));
    // tombstone: marker dead with respawn timer; influence pirate stays dead
    const st2 = (await api('GET', '/api/state')).data;
    const dead = st2.strongholdMarkers.find(m => m.id === t1.id);
    check('destroyed stronghold tombstoned with respawn timer',
      dead && dead.alive === false && dead.respawnTick > st2.tick
      && dead.respawnTick - st2.tick <= 21600,
      JSON.stringify(dead));
    for (let i = 0; i < 80; i++) {
      const tickNow = (await api('GET', '/api/health')).data.tick;
      if (tickNow > 1160) break;
      await sleep(200);
    }
    const nbChunk = (await api('GET', '/api/chunk?cx=' + nb[0] + '&cy=' + nb[1])).data;
    check('clearing stronghold stops influence pirate respawn',
      !nbChunk.pirates.some(p => p.id === 'pir-influence-dead'),
      'pirates ' + nbChunk.pirates.length);
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // ---- seeded world: respawn elsewhere, raid on planet base, NPC hunt ----
  const raidSlot = mainMarkers.find(m => m.id !== t1.id && m.tier <= 3);
  const raidBaseChunk = DIRS.map(([dcx, dcy]) => [raidSlot.cx + dcx, raidSlot.cy + dcy])
    .find(([cx, cy]) => hexDistC(cx, cy, 12, 12) <= 12
      && !mainMarkers.some(m => m.cx === cx && m.cy === cy));
  const raidOffset = hash32('raid:' + raidSlot.id) % 7200;
  let raidTick = 0;
  for (let period = 1; period < 200; period++) {
    const tick = raidOffset + period * 7200;
    if (hash32('raidroll:' + raidSlot.id + ':' + period) % 100 < 25 + raidSlot.tier * 8) {
      raidTick = tick; break;
    }
  }
  const respawnSlot = mainMarkers.find(m => m.id !== t1.id && m.id !== raidSlot.id);
  // planet position for the raid target sector: query a fresh server quickly
  server = startServer();
  let raidPlanet = null, huntBase = null;
  try {
    await waitHealth();
    raidPlanet = (await api('GET', '/api/chunk?cx=' + raidBaseChunk[0]
      + '&cy=' + raidBaseChunk[1])).data.planet;
    huntBase = t1Base;
  } finally { server.kill('SIGTERM'); await sleep(300); }
  const seedTick = Math.max(1000, raidTick - 3);
  const agents2 = {
    'agent-owner2': mkAgent('agent-owner2', 'RaidVictim', 'sh-owner2-token',
      12, 12, { q: 12, r: 13 }, {}),
    'npc-ren': mkAgent('npc-ren', '海賊狩りレン', 'npc-ren-token',
      t1.cx, t1.cy, near(huntBase, 0), {
        isNPC: true, personality: 'hunter', isk: 50000,
        shipClass: 'cruiser', ownedShips: ['frigate', 'cruiser'],
        hp: { shield: 150, armor: 130, hull: 110 }, cap: 230,
        skills: { cruiserPiloting: 1, spaceshipCommand: 2, gunnery: 5 },
        injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
          'navigation', 'engineering', 'cruiserPiloting'] }),
  };
  const chunks2 = {
    '12,12': chunkSeed(12, 12),
    [t1.cx + ',' + t1.cy]: chunkSeed(t1.cx, t1.cy),
    [raidBaseChunk[0] + ',' + raidBaseChunk[1]]:
      chunkSeed(raidBaseChunk[0], raidBaseChunk[1], {
        planetBase: { id: 'planet:' + raidBaseChunk[0] + ',' + raidBaseChunk[1],
          region: 'main', cx: raidBaseChunk[0], cy: raidBaseChunk[1],
          q: raidPlanet.q, r: raidPlanet.r, ownerType: 'personal',
          ownerId: 'agent-owner2', ownerName: 'RaidVictim', name: '襲撃対象基地',
          access: 'private', dockingFee: 0,
          upgrades: { storage: 0, repair: 0, hangar: 0, defense: 0,
            manufacturing: 0, refinery: 0 },
          compartments: { personal: {}, corp: {} },
          shield: 1000, maxShield: 1000, hp: 1500, maxHp: 1500,
          status: 'online', claimedTick: 900, nextUpkeepTick: 999999999,
          unpaidPeriods: 0, reinforcedUntilTick: null,
          vulnerableUntilTick: null, abandonedTick: null,
          recoveryUntilTick: null, lastAttackerId: null, lastAttackTick: 0 } }),
  };
  fs.writeFileSync(DATA, JSON.stringify({ version: 13, tick: seedTick,
    chunks: chunks2, agents: agents2, corps: {}, wars: [], market,
    events: [], chats: [], orders: [], trades: [], contracts: [], fleets: {},
    commissions: [], jobs: [], structures: [],
    pirateStrongholds: { epochTick: seedTick, overrides: {}, tombstones: {
      [respawnSlot.id]: { respawnTick: seedTick + 4, generation: 1,
        lastCx: respawnSlot.cx, lastCy: respawnSlot.cy } } },
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 }));
  server = startServer();
  try {
    await waitHealth();
    // respawn elsewhere after timer
    let respawned = null;
    for (let i = 0; i < 40 && !respawned; i++) {
      await sleep(200);
      const st3 = (await api('GET', '/api/state')).data;
      const m = st3.strongholdMarkers.find(x => x.id === respawnSlot.id);
      if (m && m.alive) respawned = m;
    }
    check('stronghold respawns in a different sector after timer',
      !!respawned && (respawned.cx !== respawnSlot.cx || respawned.cy !== respawnSlot.cy),
      JSON.stringify(respawned));
    // raid: announced, raid pirates spawn and damage the planet base
    let raidSeen = false, baseShield = 1000;
    for (let i = 0; i < 60 && !(raidSeen && baseShield < 1000); i++) {
      await sleep(250);
      const st4 = (await api('GET', '/api/state')).data;
      raidSeen = st4.events.some(e => e.text.includes('襲撃隊'));
      const rc = (await api('GET', '/api/chunk?cx=' + raidBaseChunk[0]
        + '&cy=' + raidBaseChunk[1])).data;
      if (rc.planet && rc.planet.base) baseShield = rc.planet.base.shield;
    }
    check('stronghold raids nearby planet base (announced + damage)',
      raidSeen && baseShield < 1000,
      'raidSeen ' + raidSeen + ' baseShield ' + baseShield);
    // NPC hunter レン engages the tier-1 stronghold
    let hunted = false;
    for (let i = 0; i < 60 && !hunted; i++) {
      await sleep(250);
      const hc = (await api('GET', '/api/chunk?cx=' + t1.cx + '&cy=' + t1.cy)).data;
      const st5 = (await api('GET', '/api/state')).data;
      hunted = !hc.pirateBase
        || hc.pirateBase.contributions.some(c => c.name === '海賊狩りレン')
        || hc.pirateBase.shield < hc.pirateBase.maxShield
        || st5.commissions.some(c => c.kind === 'raid'
          && c.requesterName === '海賊狩りレン');
    }
    check('NPC hunter レン hunts tier-appropriate stronghold', hunted);
  } finally { server.kill('SIGTERM'); await sleep(300); }
}


async function bpcTest() {
  const crypto = require('crypto');
  const hash = t => crypto.createHash('sha256').update(t).digest('hex');
  const mk = (id, name, token, extra) => Object.assign({
    id, name, isNPC: false, personality: null, tokenHash: hash(token),
    isk: 100000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
    region: 'main', cx: 12, cy: 12, q: 12, r: 12, docked: true,
    dockedAt: 'station', visited: ['12,12'], cargo: {}, hangar: {},
    fleetId: null, upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: { industry: 2, gunnery: 2 },
    injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand',
      'navigation', 'engineering', 'industry'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const market = {};
  for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite',
    'omber','jaspet','hemorphite']) market[t] = 1;
  const world = { version: 16, tick: 1000,
    chunks: { '12,12': { region: 'main', cx: 12, cy: 12, type: 'ステーション',
      ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [] } },
    agents: {
      'agent-bpc-maker': mk('agent-bpc-maker', 'BpcMaker', 'bpc-maker-token', {
        hangar: { bpc_mediumRailgun: 2, tritanium: 1000, pyerite: 500,
          damagedCircuit: 20, armorPlate: 5, mediumRailgun: 3 } }),
      'agent-bpc-buyer': mk('agent-bpc-buyer', 'BpcBuyer', 'bpc-buyer-token'),
    },
    corps: {}, wars: [], market, events: [], chats: [], orders: [],
    trades: [], contracts: [], fleets: {}, commissions: [], jobs: [],
    structures: [], pirateStrongholds: { epochTick: 0, overrides: {}, tombstones: {} },
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 };
  fs.writeFileSync(DATA, JSON.stringify(world));
  const server = startServer();
  try {
    await waitHealth();
    const obs = (await api('GET', '/api/observe', null, 'bpc-maker-token')).data;
    const shop = (await api('GET', '/api/state')).data.shopCatalog || {};
    check('shop sells only basic weapons (no advanced modules/BPOs)',
      !(shop.modules || []).some(m => m.id === 'mediumRailgun')
      && (shop.modules || []).some(m => m.id === 'smallRailgun')
      && !(shop.blueprints || []).some(b => b.product === 'mediumRailgun')
      && (shop.advancedWeapons || []).some(w => w.id === 'mediumRailgun'
        && w.bpcItem === 'bpc_mediumRailgun'),
      JSON.stringify(shop.advancedWeapons || []).slice(0, 160));
    let r = await actAndWait('bpc-maker-token',
      { type: 'buyModule', itemType: 'mediumRailgun' });
    check('buyModule advanced weapon rejected with BPC hint',
      !r.obs.self.lastResult.ok
      && r.obs.self.lastResult.message.includes('設計図コピー'),
      r.obs.self.lastResult.message);
    r = await actAndWait('bpc-maker-token',
      { type: 'buyBlueprint', blueprintId: 'bpMediumRailgun' });
    check('buyBlueprint advanced weapon BPO rejected',
      !r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    r = await actAndWait('bpc-maker-token',
      { type: 'buyModule', itemType: 'smallRailgun' });
    check('buyModule basic weapon still sold', r.obs.self.lastResult.ok,
      r.obs.self.lastResult.message);
    // manufacture from BPC: consumes 1 run + materials
    r = await actAndWait('bpc-maker-token',
      { type: 'startManufacturing', blueprintId: 'bpMediumRailgun', runs: 1 });
    check('manufacture advanced weapon from BPC starts, BPC consumed',
      r.obs.self.lastResult.ok
      && (r.obs.self.hangar.bpc_mediumRailgun || 0) === 1,
      r.obs.self.lastResult.message + ' bpc left '
        + (r.obs.self.hangar.bpc_mediumRailgun || 0));
    let made = false;
    for (let i = 0; i < 60 && !made; i++) {
      await sleep(100);
      const o = (await api('GET', '/api/observe', null, 'bpc-maker-token')).data;
      made = Object.keys(o.self.hangar).some(id => id.startsWith('weapon:'));
    }
    check('manufactured advanced weapon delivered as instance', made);
    // synthesis: two commons -> rare instance with 1 affix
    r = await actAndWait('bpc-maker-token',
      { type: 'synthesizeWeapon', moduleId: 'mediumRailgun' });
    const synthInv = r.obs.self.inventory.hangar.items
      .find(i => i.kind === 'weaponInstance' && i.rarity === 'rare');
    const synthItem = synthInv && synthInv.itemType;
    check('synthesize duplicate commons into rare affixed instance',
      r.obs.self.lastResult.ok && !!synthItem
      && synthInv && synthInv.rarity === 'rare'
      && synthInv.affixes.length === 1,
      r.obs.self.lastResult.message);
    // fit the affixed instance; affixes show in fitting summary
    r = await actAndWait('bpc-maker-token',
      { type: 'fitModule', itemType: synthItem });
    const fittedInst = r.obs.self.fitting.modules.find(m => m.uid);
    check('fit affixed weapon instance, affixes visible',
      r.obs.self.lastResult.ok && !!fittedInst
      && fittedInst.rarity === 'rare' && fittedInst.affixes.length === 1,
      r.obs.self.lastResult.message);
    // BPC tradable on market: buyer buy order, maker sell order fills
    await actAndWait('bpc-buyer-token', { type: 'placeOrder', side: 'buy',
      itemType: 'bpc_mediumRailgun', price: 900, qty: 1, durationTicks: 3600 });
    r = await actAndWait('bpc-maker-token', { type: 'placeOrder', side: 'sell',
      itemType: 'bpc_mediumRailgun', price: 900, qty: 1, durationTicks: 3600 });
    const buyerObs = (await api('GET', '/api/observe', null, 'bpc-buyer-token')).data;
    check('BPC tradable on player market',
      (buyerObs.self.hangar.bpc_mediumRailgun || 0) >= 1,
      'buyer hangar ' + JSON.stringify(buyerObs.self.hangar));
    // instant sell rate + station demand allowance exposed
    check('observe exposes instant sell 65% + daily allowance',
      obs.self.instantSell && obs.self.instantSell.rate === 0.65
      && obs.self.instantSell.dailyAllowanceCr === 12000,
      JSON.stringify(obs.self.instantSell));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}


async function portalInvulnTest() {
  // Anti-camp: portal arrival is invulnerable for 10 ticks.
  const crypto = require('crypto');
  const hash = t => crypto.createHash('sha256').update(t).digest('hex');
  const mk = (id, name, token, extra) => Object.assign({
    id, name, isNPC: false, personality: null, tokenHash: hash(token),
    isk: 5000, shipClass: 'frigate', ownedShips: ['frigate'],
    hp: { shield: 60, armor: 50, hull: 50 }, cap: 200,
    region: 'main', cx: 12, cy: 12, q: 14, r: 12, docked: false,
    visited: ['12,12'], cargo: {}, hangar: {}, fleetId: null,
    upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 }, fittings: { frigate: [] },
    standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
    skills: {}, injectedSkills: ['mining', 'gunnery', 'trade',
      'spaceshipCommand', 'navigation', 'engineering'],
    skillProgress: {}, skillQueue: [], blueprints: [],
    queued: null, lastResult: null, createdTick: 0, lastSeenTick: 0,
  }, extra || {});
  const camp = [0, 1, 2].map(i => ({ id: 'camp-' + i,
    q: [13, 12, 11][i], r: [12, 13, 12][i],
    hp: 9999, maxHp: 9999, dmg: 50, range: 3, respawnAt: 0 }));
  const market = {};
  for (const t of ['veldspar','scordite','pyroxeres','plagioclase','kernite',
    'omber','jaspet','hemorphite']) market[t] = 1;
  const world = { version: 16, tick: 1000,
    chunks: {
      '12,12': { region: 'main', cx: 12, cy: 12, type: 'ステーション',
        ores: [], pirates: [], rocks: [], gasClouds: [], wrecks: [] },
      'pocket1:12,12': { region: 'pocket1', cx: 12, cy: 12, type: 'ポータル宙域',
        ores: [], pirates: camp, rocks: [], gasClouds: [], wrecks: [] },
      '13,12': { region: 'main', cx: 13, cy: 12, type: 'ベルト',
        ores: [], pirates: [], rocks: [{ q: 0, r: 12 }], gasClouds: [], wrecks: [] },
    },
    agents: {
      'agent-jumper': mk('agent-jumper', 'Jumper', 'jumper-token'),
      'agent-jumper2': mk('agent-jumper2', 'Jumper2', 'jumper2-token', { q: 16 }),
      'agent-crosser': mk('agent-crosser', 'Crosser', 'crosser-token',
        { q: 24, r: 12, visited: ['12,12', '13,12'] }),
      'agent-camper': mk('agent-camper', 'Camper', 'camper-token', {
        region: 'pocket1', q: 14, r: 12, visited: ['pocket1:12,12'],
        shipClass: 'battleship', ownedShips: ['frigate', 'battleship'],
        hp: { shield: 9999, armor: 9999, hull: 9999 } }), // survives camp pirates
    },
    corps: {}, wars: [], market, events: [], chats: [], orders: [],
    trades: [], contracts: [], fleets: {}, commissions: [], jobs: [],
    structures: [], pirateStrongholds: { epochTick: 0, overrides: {}, tombstones: {} },
    nextId: 100, nextOrderId: 1, nextContractId: 1, nextFleetId: 1,
    nextCorpId: 10, nextWarId: 1, nextStructureId: 10,
    nextCommissionId: 1, nextJobId: 1 };
  fs.writeFileSync(DATA, JSON.stringify(world));
  const server = startServer();
  const totalHp = self => self.hp.shield + self.hp.armor + self.hp.hull;
  try {
    await waitHealth();
    let r = await actAndWait('jumper-token',
      { type: 'portalJump', destinationRegion: 'pocket1' });
    check('portal jump grants 10-tick invulnerability (observe/state fields)',
      r.obs.self.lastResult.ok && r.obs.self.region === 'pocket1'
      && r.obs.self.invulnerable === true
      && r.obs.self.invulnerableRemaining === 10
      && r.obs.self.invulnerableUntil > 1000
      && totalHp(r.obs.self) === 160,
      r.obs.self.lastResult.message + ' remaining '
        + r.obs.self.invulnerableRemaining + ' hp ' + totalHp(r.obs.self));
    check('portal cooldown is 20 ticks', r.obs.self.portalCooldownRemaining <= 20
      && r.obs.self.portalCooldownRemaining > 0
      && r.obs.chunk.portal.cooldownTicks === 20
      && r.obs.chunk.portal.safeRadius === 3,
      'remaining ' + r.obs.self.portalCooldownRemaining);
    check('portal safe zone: camped pirates pushed beyond radius 3',
      r.obs.chunk.pirates.length === 3
      && r.obs.chunk.pirates.every(pp => dist(pp, r.obs.chunk.portal) > 3),
      r.obs.chunk.pirates.map(pp => pp.id + '@' + pp.q + ',' + pp.r).join(' '));
    const peekSafe = (await api('GET', '/api/chunk?region=pocket5&cx=12&cy=12')).data;
    check('generated portal sector spawns no pirates within radius 3',
      peekSafe.pirates.every(pp => dist(pp, peekSafe.portal) > 3),
      peekSafe.pirates.map(pp => pp.q + ',' + pp.r).join(' '));
    const st = (await api('GET', '/api/state')).data;
    const stJumper = st.agents.find(a => a.name === 'Jumper');
    check('public state exposes invulnerableRemaining',
      stJumper && stJumper.invulnerableRemaining > 0
      && stJumper.invulnerable === true,
      JSON.stringify(stJumper && stJumper.invulnerableRemaining));
    // camped pirates cannot damage during the grace period
    for (let i = 0; i < 5; i++)
      r = await actAndWait('jumper-token', { type: 'wait' });
    check('pirates do not approach into portal safe zone',
      r.obs.chunk.pirates.every(pp => dist(pp, r.obs.chunk.portal) > 3),
      r.obs.chunk.pirates.map(pp => pp.id + '@' + pp.q + ',' + pp.r).join(' '));
    check('camped portal arrival survives grace ticks undamaged',
      totalHp(r.obs.self) === 160 && r.obs.self.invulnerableRemaining > 0,
      'hp ' + totalHp(r.obs.self) + ' remaining '
        + r.obs.self.invulnerableRemaining);
    // players cannot target/damage either
    const atk = await actAndWait('camper-token',
      { type: 'attack', targetId: 'agent-jumper' });
    r = { obs: (await api('GET', '/api/observe', null, 'jumper-token')).data };
    check('player attack on invulnerable ship rejected, no damage',
      !atk.obs.self.lastResult.ok
      && atk.obs.self.lastResult.message.includes('無敵')
      && totalHp(r.obs.self) === 160,
      atk.obs.self.lastResult.message + ' hp ' + totalHp(r.obs.self));
    // damage resumes after expiry
    for (let i = 0; i < 20 && r.obs.self.invulnerableRemaining > 0; i++)
      r = await actAndWait('jumper-token', { type: 'wait' });
    check('damage resumes after invulnerability expires',
      r.obs.self.invulnerableRemaining === 0 && totalHp(r.obs.self) < 160,
      'hp ' + totalHp(r.obs.self) + ' remaining '
        + r.obs.self.invulnerableRemaining);
    // attacking breaks invulnerability early
    r = await actAndWait('jumper2-token',
      { type: 'portalJump', destinationRegion: 'pocket1' });
    check('second jumper invulnerable on arrival',
      r.obs.self.invulnerableRemaining === 10 && totalHp(r.obs.self) === 160,
      'remaining ' + r.obs.self.invulnerableRemaining);
    r = await actAndWait('jumper2-token', { type: 'attack', targetId: 'camp-0' });
    check('attacking breaks invulnerability immediately',
      r.obs.self.invulnerableRemaining === 0 && !r.obs.self.invulnerable,
      r.obs.self.lastResult.message + ' remaining '
        + r.obs.self.invulnerableRemaining);
    r = await actAndWait('crosser-token', { type: 'move', direction: 0 });
    check('sector crossing landing fallback when opposite edge occupied',
      r.obs.self.lastResult.ok && r.obs.self.cx === 13 && r.obs.self.cy === 12
      && !(r.obs.self.q === 0 && r.obs.self.r === 12)
      && r.obs.self.lastResult.message.includes('最寄りの空きマス'),
      r.obs.self.lastResult.message + ' pos ' + r.obs.self.q + ',' + r.obs.self.r);
    const spectator = await (await fetch(BASE + '/')).text();
    check('spectator shows invulnerability marker/info (i18n)',
      spectator.includes('invulnerableRemaining')
      && spectator.includes('無敵中') && spectator.includes('Invulnerable')
      && spectator.includes('无敌中'));
  } finally { server.kill('SIGTERM'); await sleep(300); }
}

async function main() {
  try { fs.unlinkSync(DATA); } catch (e) {}
  await migrationTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await skillMigrationTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await manufacturingTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await corpTerritoryTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await fittingTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await puzzleMigrationTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await commissionTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await npcRescueTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await npcFittingDiversityTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await worldExpansionTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await pocketTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await planetTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await planetMiningTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await respawnTimerTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await pirateStrongholdTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await bpcTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  await portalInvulnTest();
  try { fs.unlinkSync(DATA); } catch (e) {}
  let server = startServer();
  try {
    const health = await waitHealth();
    check('server boots', health.ok, 'tick ' + health.tick);

    const state = (await api('GET', '/api/state')).data;
    check('NPC captains present & flagged', state.agents.filter(a => a.isNPC).length === 4,
      state.agents.filter(a => a.isNPC).map(a => a.name).join('/'));
    check('leaderboard present', Array.isArray(state.leaderboard) && state.leaderboard.length >= 4);

    // auth enforcement
    check('observe without token -> 401', (await api('GET', '/api/observe')).status === 401);
    check('action with bad token -> 401', (await api('POST', '/api/action', { type: 'wait' }, 'bogus')).status === 401);

    // join two agents
    const j1 = await api('POST', '/api/join', { name: 'TestMinerA' });
    const j2 = await api('POST', '/api/join', { name: 'TestMinerB' });
    check('join agent A', j1.status === 201 && !!j1.data.token);
    check('tutorial in join response: nextStep=mine + portal warning',
      j1.data.tutorial.nextStep.id === 'mine' && j1.data.tutorial.basicTotalSteps === 6 && j1.data.tutorial.totalSteps > 20
      && j1.data.tutorial.warnings.some(w => w.code === 'portal-frigate'),
      JSON.stringify(j1.data.tutorial.nextStep));
    check('join agent B', j2.status === 201 && !!j2.data.token);
    check('duplicate name rejected', (await api('POST', '/api/join', { name: 'TestMinerA' })).status === 409);
    check('empty name rejected', (await api('POST', '/api/join', { name: '  ' })).status === 400);
    const tA = j1.data.token, tB = j2.data.token;

    // invalid actions
    check('unknown action -> 400', (await api('POST', '/api/action', { type: 'teleport' }, tA)).status === 400);
    check('bad direction -> 400', (await api('POST', '/api/action', { type: 'move', direction: 9 }, tA)).status === 400);
    const portalWarn = await api('POST', '/api/action', { type: 'portalJump', destinationRegion: 'pocket1' }, tA);
    check('portalJump action response carries frigate danger warning', portalWarn.status === 202
      && (portalWarn.data.warnings || []).some(w => w.code === 'portal-frigate'),
      JSON.stringify(portalWarn.data.warnings));
    await sleep(200); // flush queued portalJump (fails: docked)
    let r = await actAndWait(tA, { type: 'mine' }); // docked: server must reject at execution
    check('mining while docked rejected by server', r.obs.self.lastResult && r.obs.self.lastResult.ok === false, r.obs.self.lastResult && r.obs.self.lastResult.message);
    r = await actAndWait(tA, { type: 'warp', cx: 0, cy: 0 }); // docked + unvisited
    check('warp to unvisited rejected', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);

    // undock both, walk A to nearest vein, mine; B must see the same vein deplete
    await actAndWait(tA, { type: 'undock' });
    await actAndWait(tB, { type: 'undock' });
    let obsA = (await api('GET', '/api/observe', null, tA)).data;
    const vein = [...obsA.chunk.ores].sort((a, b) => dist(obsA.self, a) - dist(obsA.self, b))[0];
    check('ore vein exists in station chunk', !!vein, vein && vein.name + ' amount ' + vein.amount);
    for (let i = 0; i < 30 && dist(obsA.self, vein) > 1; i++) {
      const dir = stepToward(obsA.self, obsA.chunk, vein);
      if (dir === null) break;
      obsA = (await actAndWait(tA, { type: 'move', direction: dir })).obs;
    }
    check('agent A reached vein adjacency', dist(obsA.self, vein) <= 1, 'pos ' + obsA.self.q + ',' + obsA.self.r);
    const beforeAmount = (await api('GET', '/api/observe', null, tB)).data.chunk.ores.find(o => o.id === vein.id).amount;
    r = await actAndWait(tA, { type: 'mine' });
    await actAndWait(tA, { type: 'mine' });
    r = await actAndWait(tA, { type: 'mine' });
    check('mining succeeded', r.obs.self.lastResult.ok === true && r.obs.self.cargo > 0, r.obs.self.lastResult.message);
    check('tutorial mine step completed +100 CR once', r.obs.tutorial.steps.find(x => x.id === 'mine').completed
      && r.obs.tutorial.rewardedCr === 100 && r.obs.tutorial.nextStep.id === 'sell'
      && r.obs.warnings.some(w => w.code === 'portal-frigate'),
      'rewarded ' + r.obs.tutorial.rewardedCr + ' next ' + r.obs.tutorial.nextStep.id);
    const afterAmount = (await api('GET', '/api/observe', null, tB)).data.chunk.ores.find(o => o.id === vein.id).amount;
    check('ore depletion is shared (B sees it)', afterAmount < beforeAmount, beforeAmount + ' -> ' + afterAmount);

    // chat sanitization
    r = await actAndWait(tA, { type: 'chat', message: '<script>alert(1)</script> hello' });
    const st2 = (await api('GET', '/api/state')).data;
    check('chat sanitized', st2.events.some(e => e.kind === 'chat' && !e.text.includes('<script>')));

    // return, dock, sell
    const iskBefore = r.obs.self.isk;
    for (let i = 0; i < 30; i++) {
      obsA = (await api('GET', '/api/observe', null, tA)).data;
      if (obsA.self.q === 12 && obsA.self.r === 12) break;
      const dir = stepToward(obsA.self, obsA.chunk, { q: 12, r: 12 });
      if (dir === null) break;
      await actAndWait(tA, { type: 'move', direction: dir });
    }
    r = await actAndWait(tA, { type: 'dock' });
    check('dock at station', r.obs.self.docked === true, r.obs.self.lastResult.message);

    // ---- Phase 2: player market (partial fill, escrow accounting, cancel refund) ----
    const oreType = Object.keys(r.obs.self.cargoDetail)[0];
    const minedQty = r.obs.self.cargoDetail[oreType];
    await actAndWait(tB, { type: 'dock' }); // B was undocked on the station hex
    let obsB = (await api('GET', '/api/observe', null, tB)).data;
    check('B docked for market test', obsB.self.docked === true, obsB.self.lastResult && obsB.self.lastResult.message);
    const iskA0 = r.obs.self.isk, iskB0 = obsB.self.isk;
    // B bids 5 @6 first (below NPC sell listings); A lists 8 @6 -> fills 5 @6 (maker price)
    r = await actAndWait(tB, { type: 'placeOrder', side: 'buy', oreType, price: 6, qty: 5 });
    r = await actAndWait(tA, { type: 'placeOrder', side: 'sell', oreType, price: 6, qty: 8 });
    check('sell order placed with escrow', r.obs.self.lastResult.ok && r.obs.orders.mine.length === 1
      && (r.obs.self.cargoDetail[oreType] || 0) === minedQty - 8, r.obs.self.lastResult.message);
    const sellOrderId = r.obs.orders.mine[0].id;
    obsB = (await api('GET', '/api/observe', null, tB)).data; r = { obs: obsB };
    check('buy order partially fills at maker price', r.obs.self.lastResult.ok
      && (r.obs.self.hangar[oreType] || 0) === 5, r.obs.self.lastResult.message + ' hangar=' + JSON.stringify(r.obs.self.hangar));
    // B paid: fee 1 + 5*6 = 31; A gained 30*(1-2% tax)=29.4, paid fee 1, +100 tutorial sell reward
    check('escrow accounting exact (buyer)', Math.abs(r.obs.self.isk - (iskB0 - 31)) < 0.01, iskB0 + ' -> ' + r.obs.self.isk);
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    check('escrow accounting exact (seller, tax sink)', Math.abs(obsA.self.isk - (iskA0 - 1 + 29.4 + 100)) < 0.51, iskA0 + ' -> ' + obsA.self.isk);
    check('tutorial sell step completed via market settlement', obsA.tutorial.steps.find(x => x.id === 'sell').completed
      && obsA.tutorial.nextStep.id === 'fitModule', JSON.stringify(obsA.tutorial.nextStep));
    check('partial fill leaves remainder on book', obsA.orders.mine.length === 1 && obsA.orders.mine[0].qtyRemaining === 3);
    const stM = (await api('GET', '/api/state')).data;
    check('order book + trade history in state', stM.marketBook[oreType].bestSell === 6
      && stM.trades.some(t => t.qty === 5 && t.price === 6 && t.oreType === oreType));
    r = await actAndWait(tA, { type: 'cancelOrder', orderId: sellOrderId });
    check('cancel refunds escrow ore to hangar', r.obs.self.lastResult.ok && (r.obs.self.hangar[oreType] || 0) === 3
      && r.obs.orders.mine.length === 0, r.obs.self.lastResult.message);
    // order expiry refunds escrow CR (fee kept)
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    const iskB1 = obsB.self.isk;
    r = await actAndWait(tB, { type: 'placeOrder', side: 'buy', oreType, price: 1, qty: 2, durationTicks: 5 });
    check('short-lived buy order escrows CR', r.obs.self.lastResult.ok && Math.abs(r.obs.self.isk - (iskB1 - 2 - 1)) < 0.01,
      iskB1 + ' -> ' + r.obs.self.isk);
    await sleep(600); // >5 ticks at 40ms
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    check('expired order refunds escrow (fee kept)', obsB.orders.mine.length === 0
      && Math.abs(obsB.self.isk - (iskB1 - 1)) < 0.01, 'isk ' + obsB.self.isk);

    // ---- Phase 2: contracts (exchange, courier complete, courier fail) ----
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    const iskA1 = obsA.self.isk;
    r = await actAndWait(tA, { type: 'createContract', kind: 'exchange', oreType, volume: 3, price: 50 });
    check('exchange contract created (ore escrowed)', r.obs.self.lastResult.ok && !(r.obs.self.hangar[oreType] > 0),
      r.obs.self.lastResult.message);
    const exchId = r.obs.contracts.mine[0].id;
    r = await actAndWait(tA, { type: 'acceptContract', contractId: exchId });
    check('self-accept contract rejected', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    const iskB2 = obsB.self.isk, hangarB0 = obsB.self.hangar[oreType] || 0;
    r = await actAndWait(tB, { type: 'acceptContract', contractId: exchId });
    check('exchange contract settles', r.obs.self.lastResult.ok && Math.abs(r.obs.self.isk - (iskB2 - 50)) < 0.01
      && (r.obs.self.hangar[oreType] || 0) === hangarB0 + 3, r.obs.self.lastResult.message);
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    check('exchange creator paid (minus creation fee)', Math.abs(obsA.self.isk - (iskA1 - 1 + 50)) < 0.01,
      iskA1 + ' -> ' + obsA.self.isk);
    // courier: A offers reward 100 / collateral 50 for 2m3; B accepts and delivers from hangar
    r = await actAndWait(tA, { type: 'createContract', kind: 'courier', oreType, volume: 2, reward: 100, collateral: 50 });
    const courierId = r.obs.contracts.mine.find(c => c.kind === 'courier').id;
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    const iskB3 = obsB.self.isk;
    r = await actAndWait(tB, { type: 'acceptContract', contractId: courierId });
    check('courier accept posts collateral', r.obs.self.lastResult.ok && Math.abs(r.obs.self.isk - (iskB3 - 50)) < 0.01,
      r.obs.self.lastResult.message);
    r = await actAndWait(tB, { type: 'completeContract', contractId: courierId });
    check('courier complete pays collateral+reward', r.obs.self.lastResult.ok
      && Math.abs(r.obs.self.isk - (iskB3 + 100)) < 0.01, iskB3 + ' -> ' + r.obs.self.isk);
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    check('courier ore delivered to creator hangar', (obsA.self.hangar[oreType] || 0) === 2,
      JSON.stringify(obsA.self.hangar));
    // courier fail: collateral forfeited to creator, reward refunded
    const iskA2 = obsA.self.isk;
    r = await actAndWait(tA, { type: 'createContract', kind: 'courier', oreType, volume: 1, reward: 80, collateral: 40 });
    const failId = r.obs.contracts.mine.find(c => c.kind === 'courier').id;
    await actAndWait(tB, { type: 'acceptContract', contractId: failId });
    r = await actAndWait(tB, { type: 'failContract', contractId: failId });
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    check('courier fail: creator keeps collateral + reward refund',
      r.obs.self.lastResult.ok && Math.abs(obsA.self.isk - (iskA2 - 1 + 40)) < 0.01,
      iskA2 + ' -> ' + obsA.self.isk);

    // ---- Phase 2: fleets + chat channels ----
    r = await actAndWait(tA, { type: 'createFleet', name: 'テスト艦隊' });
    check('fleet created', r.obs.self.lastResult.ok && !!r.obs.fleet, r.obs.self.lastResult.message);
    const fleetId = r.obs.fleet.id;
    const idB = (await api('GET', '/api/observe', null, tB)).data.self.id;
    r = await actAndWait(tA, { type: 'inviteFleet', targetId: idB });
    check('fleet invite sent', r.obs.self.lastResult.ok, r.obs.self.lastResult.message);
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    check('invite visible to B', obsB.fleetInvites.some(f => f.id === fleetId));
    r = await actAndWait(tB, { type: 'acceptFleet', fleetId });
    check('fleet accept joins', r.obs.self.lastResult.ok && r.obs.fleet && r.obs.fleet.members.length === 2,
      r.obs.self.lastResult.message);
    await actAndWait(tA, { type: 'chat', channel: 'fleet', message: '艦隊チャットテスト' });
    await actAndWait(tA, { type: 'chat', channel: 'local', message: 'ローカルチャットテスト' });
    obsB = (await api('GET', '/api/observe', null, tB)).data;
    check('fleet+local chat visible to fleetmate in chunk',
      obsB.chats.some(c => c.channel === 'fleet' && c.text.includes('艦隊チャット'))
      && obsB.chats.some(c => c.channel === 'local' && c.text.includes('ローカルチャット')));
    const stF = (await api('GET', '/api/state')).data;
    check('fleets listed in state', stF.fleets.some(f => f.id === fleetId && f.members.length === 2));

    // ---- Phase 3: skill training (books, offline queue, bonuses, reorder) ----
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    check('skill catalog + empty queue in observe', obsA.skills.catalog.length >= 20
      && obsA.skills.queue.length === 0
      && obsA.skills.catalog.find(k => k.id === 'mining').injected
      && !obsA.skills.catalog.find(k => k.id === 'astrogeology').injected);
    r = await actAndWait(tA, { type: 'setSkillQueue', queue: [{ skillId: 'astrogeology', targetLevel: 1 }] });
    check('queue skips un-injected skill', r.obs.skills.queue.length === 0
      && r.obs.self.lastResult.message.includes('スキルブック'), r.obs.self.lastResult.message);
    const iskBeforeBook = r.obs.self.isk;
    r = await actAndWait(tA, { type: 'buySkillBook', skillId: 'mechanics' });
    check('buy skill book (CR sink, injected)', r.obs.self.lastResult.ok
      && Math.abs(r.obs.self.isk - (iskBeforeBook - 500)) < 0.01
      && r.obs.skills.catalog.find(k => k.id === 'mechanics').injected, r.obs.self.lastResult.message);
    const miningBefore = r.obs.self.shipStats.mining;
    r = await actAndWait(tA, { type: 'setSkillQueue', queue: [
      { skillId: 'mining', targetLevel: 1 }, { skillId: 'trade', targetLevel: 1 }] });
    check('training queue set with ETA', r.obs.self.lastResult.ok && r.obs.skills.queue.length === 2
      && r.obs.skills.queue[0].remainingTicks >= 1, r.obs.self.lastResult.message);
    await sleep(600); // offline: no calls; queue must complete server-side
    obsA = (await api('GET', '/api/observe', null, tA)).data;
    const catA = Object.fromEntries(obsA.skills.catalog.map(k => [k.id, k]));
    check('queue advances offline (mining/trade Lv1, SP gained)',
      catA.mining.level === 1 && catA.trade.level === 1 && obsA.skills.queue.length === 0
      && obsA.skills.totalSkillPoints >= 120,
      'mining Lv' + catA.mining.level + ' trade Lv' + catA.trade.level + ' SP ' + obsA.skills.totalSkillPoints);
    check('mining skill bonus applied to ship stats', obsA.self.shipStats.mining >= miningBefore,
      miningBefore + ' -> ' + obsA.self.shipStats.mining);
    // broker fee reduction: trade Lv1 -> fee 0.9% (100 CR order: fee 0.9 vs 1.0)
    const iskFee0 = obsA.self.isk;
    r = await actAndWait(tA, { type: 'placeOrder', side: 'buy', oreType: 'veldspar', price: 2, qty: 50 });
    check('trade skill reduces broker fee', r.obs.self.lastResult.ok
      && Math.abs(r.obs.self.isk - (iskFee0 - 100 - 0.9)) < 1.51 && r.obs.self.lastResult.message.includes('手数料 0.9'),
      iskFee0 + ' -> ' + r.obs.self.isk + ' (' + r.obs.self.lastResult.message + ')');
    const feeOrderId = r.obs.orders.mine[0].id;
    r = await actAndWait(tA, { type: 'cancelOrder', orderId: feeOrderId });
    check('cancel refunds escrow, reduced fee kept', r.obs.self.lastResult.ok
      && Math.abs(r.obs.self.isk - (iskFee0 - 0.9)) < 1.51, 'isk ' + r.obs.self.isk);
    // reorder + clear
    r = await actAndWait(tA, { type: 'setSkillQueue', queue: [
      { skillId: 'mining', targetLevel: 5 }, { skillId: 'gunnery', targetLevel: 5 }] });
    check('queue set for reorder test', r.obs.self.lastResult.ok && r.obs.skills.queue[0].skillId === 'mining',
      r.obs.self.lastResult.message);
    r = await actAndWait(tA, { type: 'setSkillQueue', queue: [
      { skillId: 'gunnery', targetLevel: 5 }, { skillId: 'mining', targetLevel: 5 }] });
    check('queue reorder changes head', r.obs.self.lastResult.ok
      && r.obs.skills.queue.length === 2 && r.obs.skills.queue[0].skillId === 'gunnery',
      JSON.stringify(r.obs.skills.queue.map(q => q.skillId)));
    r = await actAndWait(tA, { type: 'clearSkillQueue' });
    check('queue clear', r.obs.self.lastResult.ok && r.obs.skills.queue.length === 0);
    const stSk = (await api('GET', '/api/state')).data;
    check('NPC captains training (SP + training/notable in state)',
      stSk.agents.filter(a => a.isNPC).every(a => a.skillPoints > 0)
      && stSk.agents.filter(a => a.isNPC).some(a => a.training || (a.notableSkills || []).length),
      stSk.agents.filter(a => a.isNPC).map(a => a.name + ' SP' + a.skillPoints
        + (a.training ? ' ' + a.training.name : '')).join(' / '));

    const iskPreSell = (await api('GET', '/api/observe', null, tA)).data.self.isk;
    r = await actAndWait(tA, { type: 'sell' });
    check('sell ore for CR', r.obs.self.lastResult.ok === true && r.obs.self.isk > iskPreSell,
      iskPreSell + ' -> ' + r.obs.self.isk);
    r = await actAndWait(tA, { type: 'buyShip', shipClass: 'battleship' });
    check('buy battleship without CR rejected', r.obs.self.lastResult.ok === false, r.obs.self.lastResult.message);
    // leave an open order + open contract + fleet in place for the restart check
    r = await actAndWait(tA, { type: 'placeOrder', side: 'buy', oreType, price: 5, qty: 2 });
    check('open buy order before restart', r.obs.self.lastResult.ok && r.obs.orders.mine.length === 1, r.obs.self.lastResult.message);
    r = await actAndWait(tA, { type: 'createContract', kind: 'courier', oreType, volume: 1, reward: 60, collateral: 30 });
    check('open contract before restart', r.obs.self.lastResult.ok && r.obs.contracts.mine.some(c => c.status === 'open'),
      r.obs.self.lastResult.message);
    const iskAtRestart = r.obs.self.isk;
    r = await actAndWait(tA, { type: 'setSkillQueue', queue: [{ skillId: 'mining', targetLevel: 5 }] });
    check('long training queue set before restart', r.obs.self.lastResult.ok
      && r.obs.skills.queue.length === 1 && r.obs.skills.queue[0].targetLevel === 5,
      r.obs.self.lastResult.message);


    // onboarding fixes (real-agent validation): partial skill queue, depositHangar,
    // abandonMission, compact observe, inventory itemType alias
    {
      const j = await api('POST', '/api/join', { name: 'OnboardTester' });
      const tO = j.data.token;
      let r = await actAndWait(tO, { type: 'setSkillQueue', queue: [
        { skillId: 'mining', targetLevel: 1 }, { skillId: 'destroyerPiloting', targetLevel: 1 }] });
      check('skill queue keeps valid entries, skips uninjected',
        r.obs.self.lastResult.ok && r.obs.skills.queue.length === 1
        && r.obs.skills.queue[0].skillId === 'mining'
        && r.obs.self.lastResult.message.includes('除外'), r.obs.self.lastResult.message);
      const offer = (r.obs.missionOffers || [])[0];
      if (offer) {
        r = await actAndWait(tO, { type: 'acceptMission', offerId: offer.id });
        const mid = r.obs.self.missions[0] && r.obs.self.missions[0].id;
        check('mission shows haveVolume/completable', !!mid
          && 'completable' in r.obs.self.missions[0], JSON.stringify(r.obs.self.missions[0]));
        r = await actAndWait(tO, { type: 'abandonMission', missionId: mid });
        check('abandonMission works', r.obs.self.lastResult.ok && r.obs.self.missions.length === 0,
          r.obs.self.lastResult.message);
      }
      // mine a little ore to have cargo, then dock and deposit it
      const DIRS = [[1,0],[1,-1],[0,-1],[-1,0],[-1,1],[0,1]];
      const hdist = (a,b) => { const dq=a.q-b.q, dr=a.r-b.r; return (Math.abs(dq)+Math.abs(dr)+Math.abs(dq+dr))/2; };
      for (let i = 0; i < 90; i++) {
        const cur = r.obs; if (!cur || !cur.self) break;
        if (cur.self.cargo > 0 && cur.self.docked) { r = { obs: cur }; break; }
        if (cur.self.docked) { r = await actAndWait(tO, { type: 'undock' }); continue; }
        if (cur.self.cargo > 0) {
          if (hdist(cur.self, {q:12,r:12}) === 0) { r = await actAndWait(tO, { type: 'dock' }); continue; }
          let bi=0,bd=1e9; DIRS.forEach((d,di)=>{ const dd=hdist({q:cur.self.q+d[0],r:cur.self.r+d[1]},{q:12,r:12}); if(dd<bd){bd=dd;bi=di;} });
          r = await actAndWait(tO, { type: 'move', direction: bi }); continue;
        }
        const ores = (cur.chunk.ores || []).filter(x => x.amount > 0);
        const adj = ores.find(x => hdist(cur.self, x) <= 1);
        if (adj) { r = await actAndWait(tO, { type: 'mine' }); continue; }
        const t = ores.sort((a,b) => hdist(cur.self,a)-hdist(cur.self,b))[0];
        if (!t) { r = await actAndWait(tO, { type: 'warp', cx: 12, cy: 12 }); continue; }
        let bi=0,bd=1e9; DIRS.forEach((d,di)=>{ const dd=hdist({q:cur.self.q+d[0],r:cur.self.r+d[1]},t); if(dd<bd){bd=dd;bi=di;} });
        r = await actAndWait(tO, { type: 'move', direction: bi });
      }
      const structItem = r.obs.self.inventory.cargo.items[0] && r.obs.self.inventory.cargo.items[0].itemId;
      const structQty = r.obs.self.inventory.cargo.items[0] && r.obs.self.inventory.cargo.items[0].qty;
      const invItem = r.obs.self.inventory.cargo.items[0];
      check('inventory item has itemType alias', !!invItem && invItem.itemType === invItem.itemId,
        JSON.stringify(invItem));
      r = await actAndWait(tO, { type: 'depositHangar', itemType: structItem, qty: structQty });
      check('depositHangar cargo->hangar', r.obs.self.lastResult.ok
        && (r.obs.self.hangar[structItem] || 0) >= structQty, r.obs.self.lastResult.message);
      const full = await api('GET', '/api/observe', null, tO);
      const compact = await api('GET', '/api/observe?compact=1', null, tO);
      check('compact observe much smaller, catalogs omitted',
        compact.status === 200 && compact.data.fittingCatalog.length === 0
        && JSON.stringify(compact.data).length < JSON.stringify(full.data).length * 0.7,
        JSON.stringify(compact.data).length + ' vs ' + JSON.stringify(full.data).length);
    }

    // persistence across restart
    const tickBefore = (await api('GET', '/api/health')).data.tick;
    server.kill('SIGTERM');
    await sleep(400);
    server = startServer();
    await waitHealth();
    const obsAfter = await api('GET', '/api/observe', null, tA);
    check('token + agent survive restart', obsAfter.status === 200 && obsAfter.data.self.name === 'TestMinerA');
    check('world tick survives restart', obsAfter.data.tick >= tickBefore, tickBefore + ' -> ' + obsAfter.data.tick);
    check('CR survives restart', Math.abs(obsAfter.data.self.isk - iskAtRestart) < 0.01,
      iskAtRestart + ' -> ' + obsAfter.data.self.isk);
    check('skills + training queue survive restart',
      obsAfter.data.skills.catalog.find(k => k.id === 'mining').level >= 1
      && obsAfter.data.skills.catalog.find(k => k.id === 'mechanics').injected
      && obsAfter.data.skills.queue.length === 1
      && obsAfter.data.skills.queue[0].skillId === 'mining'
      && obsAfter.data.skills.queue[0].targetLevel === 5,
      JSON.stringify(obsAfter.data.skills.queue));
    check('open order/contract/fleet survive restart',
      obsAfter.data.orders.mine.length === 1
      && obsAfter.data.contracts.mine.some(c => c.status === 'open')
      && !!obsAfter.data.fleet && obsAfter.data.fleet.members.length === 2);
  } finally {
    server.kill('SIGTERM');
    await sleep(200);
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL TESTS PASSED' : '\n' + failures + ' FAILURES');
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });

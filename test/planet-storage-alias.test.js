'use strict';
// Planet-base storage discoverability (2.5ch 20101 #59): a captain claimed
// a base, saw personalCompartment in observe, but could not find the
// deposit action (~50 guessed names all unknown). planetTransfer existed
// but was undiscoverable. Now storeCargo/withdrawCargo are first-class
// aliases, observe compartments carry ready-to-send transfer shapes, and
// natural synonyms (depositCargo/storeItem/...) hint at the real action.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18798, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-pstore-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'StoreTest' })).body;
    const tok = j.token;
    check('join token issued', !!tok);
    const planet = (await api('GET', '/api/chunk?cx=11&cy=12')).body.planet;
    check('planet pos known', !!planet && Number.isInteger(planet.q));
    // synonym hints work even before docking (queue-time shape check)
    let r = await api('POST', '/api/action',
      { type: 'depositCargo', itemType: 'veldspar', qty: 1 }, tok);
    check('depositCargo hints storeCargo', r.status === 400
      && /did you mean 'storeCargo'/.test(r.body.error || '')
      && /storeCargo/.test(r.body.fix || ''), JSON.stringify(r.body));
    r = await api('POST', '/api/action',
      { type: 'storeItem', itemType: 'veldspar', qty: 1 }, tok);
    check('storeItem hints storeCargo', r.status === 400
      && /did you mean 'storeCargo'/.test(r.body.error || ''),
      JSON.stringify(r.body));
    r = await api('POST', '/api/action',
      { type: 'storeCargo', itemType: 'veldspar' }, tok);
    check('storeCargo without qty rejected with shape', r.status === 400
      && /storeCargo needs itemType and qty>0/.test(r.body.error || ''),
      JSON.stringify(r.body));
    r = await api('POST', '/api/action',
      { type: 'storeCargo', itemTyp: 'veldspar', qty: 1 }, tok);
    check('storeCargo unknown field rejected', r.status === 400
      && /unknown field 'itemTyp'/.test(r.body.error || ''),
      JSON.stringify(r.body));

    // Seed: own a personal base at [11,12], docked there, cargo aboard.
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA)
        && fs.readFileSync(DATA, 'utf8').includes('StoreTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(300);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'StoreTest');
    agent.cx = 11; agent.cy = 12; agent.q = planet.q; agent.r = planet.r;
    agent.docked = true; agent.dockedAt = 'planet';
    agent.dockedPlanetKey = '11,12'; agent.cargo = { veldspar: 50 };
    agent.visited = ['12,12', '11,12'];
    if (!world.chunks['11,12']) world.chunks['11,12'] = {
      cx: 11, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [],
      gasClouds: [], wrecks: [] };
    world.chunks['11,12'].planetBase = {
      id: 'planet:11,12', region: 'main', cx: 11, cy: 12,
      q: planet.q, r: planet.r, ownerType: 'personal', ownerId: agent.id,
      ownerName: agent.name, name: 'StoreTest基地', access: 'private',
      dockingFee: 0,
      upgrades: { storage: 0, repair: 0, hangar: 0, defense: 0,
        manufacturing: 0, refinery: 0 },
      compartments: { personal: {}, corp: {} },
      shield: 1000, maxShield: 1000, hp: 1500, maxHp: 1500, status: 'online',
      claimedTick: 0, nextUpkeepTick: 999999999, unpaidPeriods: 0,
      reinforcedUntilTick: null, vulnerableUntilTick: null,
      abandonedTick: null, recoveryUntilTick: null,
      lastAttackerId: null, lastAttackTick: 0 };
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();

    const act = async a => {
      const q = await api('POST', '/api/action', a, tok);
      await sleep(200);
      const obs = (await api('GET', '/api/observe', null, tok)).body;
      return { q, obs, lr: obs.self && obs.self.lastResult };
    };
    let obs = (await api('GET', '/api/observe', null, tok)).body;
    const pc = obs.chunk.planet.base.personalCompartment;
    check('observe personalCompartment carries transfer shapes',
      pc && pc.depositAction && pc.depositAction.type === 'storeCargo'
      && pc.withdrawAction && pc.withdrawAction.type === 'withdrawCargo'
      && /storeCargo/.test(pc.note || ''), JSON.stringify(pc));

    let out = await act({ type: 'storeCargo', itemType: 'veldspar', qty: 30 });
    check('storeCargo deposits to personal compartment',
      out.lr && out.lr.ok && (out.obs.self.cargoDetail.veldspar || 0) === 20
      && JSON.stringify(out.obs.chunk.planet.base.personalCompartment.items)
        .includes('30'),
      JSON.stringify(out.lr) + ' ' + JSON.stringify(
        out.obs.chunk.planet.base.personalCompartment.items));
    out = await act({ type: 'withdrawCargo', itemType: 'veldspar', qty: 10 });
    check('withdrawCargo returns cargo',
      out.lr && out.lr.ok && (out.obs.self.cargoDetail.veldspar || 0) === 30,
      JSON.stringify(out.lr));
    out = await act({ type: 'planetTransfer', direction: 'deposit',
      itemType: 'veldspar', qty: 5, compartment: 'personal' });
    check('planetTransfer still works', out.lr && out.lr.ok
      && (out.obs.self.cargoDetail.veldspar || 0) === 25,
      JSON.stringify(out.lr));
    out = await act({ type: 'storeCargo', oreType: 'veldspar', qty: 5 });
    check('storeCargo accepts oreType alias', out.lr && out.lr.ok
      && (out.obs.self.cargoDetail.veldspar || 0) === 20,
      JSON.stringify(out.lr));
    out = await act({ type: 'withdrawCargo', itemType: 'veldspar', qty: 999 });
    check('withdrawCargo overdraw rejected', out.lr && out.lr.ok === false,
      JSON.stringify(out.lr));

    const tut = await api('GET', '/tutorial.md');
    check('tutorial documents storeCargo/withdrawCargo',
      tut.text.includes('storeCargo{itemType,qty}')
      && tut.text.includes('withdrawCargo{itemType,qty}'));
    const tutEn = await api('GET', '/tutorial.md?lang=en');
    check('en tutorial documents storeCargo/withdrawCargo',
      tutEn.text.includes('storeCargo{itemType,qty}')
      && tutEn.text.includes('withdrawCargo{itemType,qty}'));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

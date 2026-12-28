'use strict';
// Sell trap regression: sell{itemType,qty} must sell only that item, plain
// sell must not sweep modules/blueprints/structures/ships, includeModules
// opts in, and every sale returns a breakdown in lastResult.sale.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18793, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-sell-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'SellTest' })).body;
    const tok = j.token;
    // wait for the world save, then seed cargo and restart
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('SellTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(200);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'SellTest');
    agent.docked = true; agent.dockedAt = 'station'; agent.isk = 1000;
    agent.cargo = { veldspar: 10, damagedCircuit: 6, armorPlate: 2,
      weaponModule: 3, bpc_mediumRailgun: 1, sovereigntyMarker: 1,
      'ship:frigate': 1 };
    agent.hangar = { damagedCircuit: 4 };
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();
    const act = async a => { await api('POST', '/api/action', a, tok); await sleep(200);
      return (await api('GET', '/api/observe?compact=1', null, tok)).body; };

    // 1. The trap: sell{itemType,qty} sells ONLY that item/qty.
    let obs = await act({ type: 'sell', itemType: 'damagedCircuit', qty: 2 });
    let lr = obs.self.lastResult;
    check('sell{itemType,qty} ok', lr.ok, lr.message);
    check('only named item in breakdown',
      lr.sale && lr.sale.items.length === 1
      && lr.sale.items[0].itemType === 'damagedCircuit'
      && lr.sale.items[0].qty === 2, JSON.stringify(lr.sale));
    check('modules untouched by named sell',
      obs.self.cargoDetail.weaponModule === 3
      && obs.self.cargoDetail.veldspar === 10);
    check('breakdown math gross-discount-tax=net',
      Math.abs(lr.sale.gross - lr.sale.stationDiscount - lr.sale.corpTax
        - lr.sale.net) < 0.01, JSON.stringify(lr.sale));

    // 2. Plain sell: commodities only, equipment excluded + reported.
    obs = await act({ type: 'sell' });
    lr = obs.self.lastResult;
    const soldKinds = (lr.sale ? lr.sale.items : []).map(i => i.kind);
    check('plain sell ok', lr.ok, lr.message);
    check('plain sell only commodities',
      soldKinds.every(k => ['ore', 'mineral', 'salvage', 'consumable'].includes(k)),
      soldKinds.join(','));
    check('equipment still in cargo after plain sell',
      obs.self.cargoDetail.weaponModule === 3
      && obs.self.cargoDetail.bpc_mediumRailgun === 1
      && obs.self.cargoDetail.sovereigntyMarker === 1
      && obs.self.cargoDetail['ship:frigate'] === 1,
      JSON.stringify(obs.self.cargoDetail));
    check('excluded listed in breakdown',
      lr.sale.excluded.map(e => e.itemType).sort().join(',')
        === 'bpc_mediumRailgun,ship:frigate,sovereigntyMarker,weaponModule',
      JSON.stringify(lr.sale.excluded));
    check('commodities gone', !obs.self.cargoDetail.veldspar
      && !obs.self.cargoDetail.damagedCircuit
      && !obs.self.cargoDetail.armorPlate);

    // 3. Plain sell again: nothing sellable -> failure, nothing swept.
    obs = await act({ type: 'sell' });
    check('plain sell with only equipment fails',
      !obs.self.lastResult.ok && obs.self.cargoDetail.weaponModule === 3,
      obs.self.lastResult.message);

    // 4. includeModules opt-in sells equipment, never the hull.
    obs = await act({ type: 'sell', includeModules: true });
    lr = obs.self.lastResult;
    check('includeModules sell ok', lr.ok, lr.message);
    check('equipment sold, hull kept',
      !obs.self.cargoDetail.weaponModule
      && !obs.self.cargoDetail.bpc_mediumRailgun
      && !obs.self.cargoDetail.sovereigntyMarker
      && obs.self.cargoDetail['ship:frigate'] === 1,
      JSON.stringify(obs.self.cargoDetail));

    // 5. Validation: qty without itemType, bad itemType, bad flag.
    let r = await api('POST', '/api/action', { type: 'sell', qty: 3 }, tok);
    check('sell qty without itemType rejected', r.status === 400, r.body.error);
    r = await api('POST', '/api/action', { type: 'sell', itemType: 'nope', qty: 1 }, tok);
    check('sell bad itemType rejected', r.status === 400, r.body.error);
    r = await api('POST', '/api/action', { type: 'sell', includeModules: 'yes' }, tok);
    check('sell non-boolean includeModules rejected', r.status === 400, r.body.error);

    // 6. sellItems still works and carries the breakdown.
    obs = await act({ type: 'sellItems', itemType: 'damagedCircuit', qty: 2 });
    lr = obs.self.lastResult;
    check('sellItems breakdown', lr.ok && lr.sale
      && lr.sale.items[0].itemType === 'damagedCircuit'
      && lr.sale.items[0].qty === 2, lr.message);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? 'FAILURES ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();

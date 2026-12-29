'use strict';
// Unknown-field rejection: a typo'd field (sell{itemTyp:'ore'}) must be
// rejected with 400 naming the field + did-you-mean, never silently
// ignored into a bulk/destructive action. Covers all 99 action types.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18795, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-unknown-' + process.pid + '.json');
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
const ALL_TYPES = ['moveTo','goto','mineUntilFull','attackTarget','follow','keepRange',
  'retreatBelowHp','stopOrder','move','mine','minePlanet','attack','warp','dock',
  'undock','sell','repair','buyShip','switchShip','buyUpgrade','acceptMission',
  'completeMission','abandonMission','depositHangar','chat','wait','placeOrder',
  'cancelOrder','createContract','acceptContract','completeContract',
  'cancelContract','failContract','createFleet','inviteFleet','acceptFleet',
  'leaveFleet','kickFleet','warpToMember','loadHangar','buySkillBook',
  'setSkillQueue','queueSkill','clearSkillQueue','salvage','refine',
  'cancelRefining','sellItems','buyBlueprint','startManufacturing',
  'cancelManufacturing','installModule','buyModule','fitModule','unfitModule',
  'toggleModule','autoFit','optimizeFitting','useRepairKit','boardShip',
  'synthesizeWeapon','createCorp','inviteCorp','acceptCorpInvite','applyCorp',
  'acceptCorpApplication','rejectCorpApplication','leaveCorp','kickCorp',
  'setCorpRole','disbandCorp','setCorpTax','setTerritoryTax','donateCorpWallet',
  'withdrawCorpWallet','depositCorpHangar','withdrawCorpHangar',
  'setCorpStanding','declareWar','endWar','buyStructure','anchorStructure',
  'postCommission','acceptCommission','completeCommission','cancelCommission',
  'abandonCommission','portalJump','claimPlanet','dockPlanet','planetTransfer',
  'storeCargo','withdrawCargo','planetUpgrade','setPlanetAccess','renamePlanet','abandonPlanet','setHome',
  'buyInsurance'];
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp();
    const j = (await api('POST', '/api/join', { name: 'TypoTest' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('TypoTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(200);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'TypoTest');
    agent.docked = true; agent.dockedAt = 'station'; agent.isk = 5000;
    agent.cargo = { veldspar: 10, weaponModule: 3 };
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();
    const act = a => api('POST', '/api/action', a, tok);

    // The potatodos case: typo'd itemType, with and without qty.
    let r = await act({ type: 'sell', itemTyp: 'veldspar', qty: 1 });
    check('sell{itemTyp,qty} rejected 400', r.status === 400, r.body.error);
    check('error names field + did-you-mean itemType',
      /unknown field 'itemTyp'/.test(r.body.error)
      && /did you mean 'itemType'/.test(r.body.error), r.body.error);
    check('error lists allowed fields',
      /allowed fields: type, itemType, oreType, qty, includeModules/.test(r.body.error),
      r.body.error);
    r = await act({ type: 'sell', itemTyp: 'veldspar' });
    check('sell{itemTyp} (no qty, ex-bulk path) rejected', r.status === 400, r.body.error);
    await sleep(200);
    let obs = (await api('GET', '/api/observe?compact=1', null, tok)).body;
    check('cargo untouched by typo sells',
      obs.self.cargoDetail.veldspar === 10
      && obs.self.cargoDetail.weaponModule === 3,
      JSON.stringify(obs.self.cargoDetail));

    // qty:0 sells nothing (rejected, not a silent no-op sale).
    r = await act({ type: 'sell', itemType: 'veldspar', qty: 0 });
    check('sell qty:0 rejected', r.status === 400, r.body.error);

    // Multiple unknown fields are all named.
    r = await act({ type: 'sell', itemTyp: 'veldspar', quantit: 2 });
    check('multiple unknown fields named',
      r.status === 400 && /'itemTyp'/.test(r.body.error)
      && /'quantit'/.test(r.body.error), r.body.error);

    // Unknown action type gets a suggestion too.
    r = await act({ type: 'sel', itemType: 'veldspar' });
    check('unknown action type + did-you-mean',
      r.status === 400 && /unknown action type/.test(r.body.error)
      && /did you mean 'sell'/.test(r.body.error), r.body.error);

    // Destructive / economic actions: typo must not widen scope.
    const cases = [
      [{ type: 'placeOrder', side: 'sell', itemType: 'veldspar', prce: 10, qty: 1 }, 'prce', 'price'],
      [{ type: 'withdrawCorpWallet', amout: 100 }, 'amout', 'amount'],
      [{ type: 'attack', targetID: 'pirate-1' }, 'targetID', 'targetId'],
      [{ type: 'disbandCorp', confirm: true }, 'confirm', null],
      [{ type: 'abandonPlanet', force: true }, 'force', null],
      [{ type: 'move', direction: 1, steps: 3 }, 'steps', null],
      [{ type: 'wait', seconds: 5 }, 'seconds', null],
      [{ type: 'chat', message: 'hi', chanel: 'global' }, 'chanel', 'channel'],
      [{ type: 'portalJump', destination: 'pocket1' }, 'destination', 'destinationRegion'],
      [{ type: 'buyShip', shipClas: 'destroyer' }, 'shipClas', 'shipClass'],
    ];
    for (const [a, field, hint] of cases) {
      r = await act(a);
      check(a.type + ' unknown ' + field + ' rejected',
        r.status === 400 && r.body.error.includes("'" + field + "'")
        && (!hint || r.body.error.includes("did you mean '" + hint + "'")),
        r.body.error);
    }

    // Every action type rejects an unknown field (allowlist coverage).
    let allRejected = true; const notRejected = [];
    for (const t of ALL_TYPES) {
      r = await act({ type: t, bogusField: 1 });
      if (!(r.status === 400 && /unknown field 'bogusField'/.test(r.body.error || ''))) {
        allRejected = false; notRejected.push(t + ':' + r.status);
      }
    }
    check('all ' + ALL_TYPES.length + ' action types reject unknown fields',
      allRejected, notRejected.join(','));

    // Valid shapes still queue (202): aliases and standing orders included.
    const valid = [
      { type: 'sell', itemType: 'veldspar', qty: 1 },
      { type: 'sellItems', oreType: 'veldspar', qty: 1 },
      { type: 'chat', channel: 'global', message: 'typo guard ok' },
      { type: 'moveTo', cx: 12, cy: 12, q: 12, r: 12 },
      { type: 'retreatBelowHp', ratio: 0.5 },
      { type: 'follow', targetName: 'TypoTest', keepRange: 2 },
      { type: 'placeOrder', side: 'sell', oreType: 'veldspar', price: 10, qty: 1 },
      { type: 'buyModule', itemType: 'weaponModule', fit: false },
      { type: 'postCommission', kind: 'rescue', reward: 100, durationTicks: 900 },
      { type: 'stopOrder' },
    ];
    for (const a of valid) {
      r = await act(a);
      check('valid ' + a.type + ' accepted (202)', r.status === 202,
        r.status + ' ' + (r.body.error || ''));
      await sleep(120); // one queued action per tick
    }
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

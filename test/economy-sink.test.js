'use strict';
/* Progressive wealth sink: surcharge, station maintenance, corp levy. */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18792, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-economy-test-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) failures++; };
async function api(method, p, body, token) {
  const res = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function act(token, action) {
  await api('POST', '/api/action', action, token); await sleep(150);
  return (await api('GET', '/api/observe?compact=1', null, token)).data;
}
const seed = (id, name, token, over) => Object.assign({
  id, name, isNPC: false, personality: null,
  tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
  isk: 600, shipClass: 'frigate', ownedShips: ['frigate'],
  hp: { shield: 60, armor: 50, hull: 50 }, cap: 120,
  cx: 12, cy: 12, q: 12, r: 12, docked: true, visited: ['12,12'],
  cargo: {}, hangar: {}, fleetId: null, corpId: null, corpRole: null,
  securityStatus: 0, blueprints: [],
  upgrades: { weapon: 0, mining: 0, cargo: 0, shield: 0 }, fittings: { frigate: [] },
  standing: 0, missions: [], missionSeq: 0, kills: 0, mined: 0, earned: 0,
  skills: {}, injectedSkills: ['mining', 'gunnery', 'trade', 'spaceshipCommand', 'navigation', 'engineering'],
  skillProgress: {}, skillQueue: [], queued: null, lastResult: null,
  createdTick: 0, lastSeenTick: 0,
}, over || {});
(async () => {
  const market = {}; for (const t of ['veldspar', 'scordite', 'pyroxeres', 'plagioclase', 'kernite', 'omber', 'jaspet', 'hemorphite']) market[t] = 1;
  const agents = {
    rich: seed('rich', 'Rich', 'rich-token', { isk: 50000, cargo: { veldspar: 10000 },
      nextStationMaintenanceTick: 53 }),
    poor: seed('poor', 'Poor', 'poor-token', { isk: 600, cargo: { veldspar: 10000 } }),
    broke: seed('broke', 'BrokeRich', 'broke-token', { isk: 800,
      hangar: { hemorphite: 1000 }, nextStationMaintenanceTick: 53 }),
  };
  const corps = { 'corp-x': { id: 'corp-x', name: '金満商会', ticker: 'RICH', ceoId: 'rich',
    members: ['rich'], roles: { rich: 'ceo' }, invites: [], applications: [],
    wallet: 30000, hangar: {}, taxRate: 0.1, territoryTaxRate: 0.1, standings: {},
    color: '#ffcc66', createdTick: 0, nextStationMaintenanceTick: 53 } };
  agents.rich.corpId = 'corp-x'; agents.rich.corpRole = 'ceo';
  fs.writeFileSync(DATA, JSON.stringify({ version: 10, tick: 50,
    chunks: { '12,12': { cx: 12, cy: 12, type: 'ステーション', ores: [], rocks: [], wrecks: [], pirates: [], sovereignty: null } },
    agents, corps, market, events: [], nextId: 100, orders: [], trades: [], contracts: [], commissions: [] }));
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40', DATA_FILE: DATA },
      stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    for (let i = 0; i < 100; i++) { try { if ((await api('GET', '/api/health')).data.ok) break; } catch (e) {} await sleep(100); }
    let rich = (await api('GET', '/api/observe?compact=1', null, 'rich-token')).data;
    check('rich surcharge bracket', rich.self.economy.wealthSurchargeRate === 0.035
      && rich.self.economy.stationMaintenance.estimatedCr > 200,
      JSON.stringify(rich.self.economy));
    const poor0 = (await api('GET', '/api/observe?compact=1', null, 'poor-token')).data;
    check('poor no surcharge', poor0.self.economy.wealthSurchargeRate === 0
      && poor0.self.economy.stationMaintenance.estimatedCr === 0);
    await sleep(400); // maintenance tick passes
    rich = (await api('GET', '/api/observe?compact=1', null, 'rich-token')).data;
    check('maintenance collected, reserve kept', rich.self.isk < 50000 && rich.self.isk > 49000,
      'isk ' + rich.self.isk);
    const broke = (await api('GET', '/api/observe?compact=1', null, 'broke-token')).data;
    check('cash-poor asset-rich not seized below reserve', broke.self.isk === 800,
      'isk ' + broke.self.isk);
    const st = (await api('GET', '/api/state')).data;
    check('corp wallet levy', st.corps.find(c => c.id === 'corp-x').wallet === 29900,
      JSON.stringify(st.corps.map(c => c.wallet)));
    // instant sell: same cargo, rich gets thinner bid than poor
    const richBefore = rich.self.isk;
    rich = await act('rich-token', { type: 'sell' });
    const richGain = rich.self.isk - richBefore;
    const poor = await act('poor-token', { type: 'sell' });
    const poorGain = poor.self.isk - 600;
    check('rich instant-sell bid thinner', richGain > 0 && richGain < poorGain * 0.7,
      'rich +' + Math.round(richGain) + ' poor +' + Math.round(poorGain));
  } finally {
    server.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();

'use strict';
// Regression: evacuatePlanetOccupants shadowed the global key() helper with
// a local planet key string, crashing the tick (TypeError: key is not a
// function) when an abandoned base's recovery period ended with a captain
// still docked at the planet. Live crash 2026-12-29.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18831, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-abandon-' + process.pid + '.json');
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
      stdio: ['ignore', 'pipe', 'pipe'] });
}
async function waitUp(srv) {
  for (let i = 0; i < 100; i++) {
    if (srv.exitCode !== null) throw new Error('server exited ' + srv.exitCode);
    try { if ((await api('GET', '/api/health')).body.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp(srv);
    const j = (await api('POST', '/api/join', { name: 'EvacTest' })).body;
    check('join token issued', !!j.token);
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA)
        && fs.readFileSync(DATA, 'utf8').includes('EvacTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(300);

    // Seed: captain docked at an abandoned planet base whose recovery
    // period has already ended, so the first tick finalizes it.
    const w = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(w.agents).find(a => a.name === 'EvacTest');
    if (!w.chunks['11,12']) w.chunks['11,12'] = {
      cx: 11, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [],
      gasClouds: [], wrecks: [] };
    const chunk = w.chunks['11,12'];
    check('seed agent+chunk found', !!agent && !!chunk);
    chunk.planetBase = {
      id: 'base-evac-test', name: 'EvacTest基地', ownerType: 'personal',
      ownerId: agent.id, ownerName: agent.name, access: 'private',
      dockingFee: 0, status: 'abandoned', unpaidPeriods: 3,
      claimedTick: 1, nextUpkeepTick: 999999999,
      abandonedTick: 1, recoveryUntilTick: 1,
      reinforcedUntilTick: null, vulnerableUntilTick: null,
      shield: 0, maxShield: 100, hp: 100, maxHp: 100, upgrades: {},
      compartments: { corp: {}, personal: { [agent.id]: { veldspar: 5 } } },
    };
    agent.region = 'main'; agent.cx = 11; agent.cy = 12;
    agent.docked = true; agent.dockedAt = 'planet';
    agent.dockedPlanetKey = '11,12'; agent.home = '11,12';
    agent.visited = (agent.visited || []).filter(k => k !== '12,12');
    fs.writeFileSync(DATA, JSON.stringify(w));

    let stderr = '';
    srv = start();
    srv.stderr.on('data', d => { stderr += d; });
    await waitUp(srv);
    await sleep(800); // several ticks: processPlanetBases finalizes
    check('server survived finalize tick', srv.exitCode === null, stderr.slice(0, 300));
    const health = await api('GET', '/api/health');
    check('health ok after finalize', health.body.ok === true);
    const obs = (await api('GET', '/api/observe?lite=1', null, j.token)).body;
    const self = obs.self || obs.agent || {};
    check('captain evacuated to station sector',
      self.cx === 12 && self.cy === 12, JSON.stringify({ cx: self.cx, cy: self.cy }));
    check('captain docked at station', self.dockedAt === 'station' || self.docked === true,
      JSON.stringify({ docked: self.docked, dockedAt: self.dockedAt }));
    const state = (await api('GET', '/api/state')).body;
    const bases = state.planetBases || [];
    check('abandoned base finalized (unclaimed)',
      !bases.some(b => b.name === 'EvacTest基地'));
  } catch (e) {
    check('test completed', false, e.message);
  } finally {
    if (srv) srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAIL' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();

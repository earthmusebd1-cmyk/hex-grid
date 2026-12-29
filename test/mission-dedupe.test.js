'use strict';
// Regression (レンチ report 2026-12-29): identical official missions were
// listed 3x on the board and could be stack-accepted. Offers must never
// repeat content within the board or against accepted missions.
// Also pins the tick crash guard added after the 2026-12-29 outage.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18832, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-mission-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
const sig = m => m.kind === 'mining' ? 'mining:' + m.oreType + ':' + m.volume
  : m.kind === 'stronghold' ? 'stronghold:' + m.strongholdId
  : m.kind + ':' + m.kills;
async function api(m, p, b, t) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  let body = {}; try { body = JSON.parse(await r.text()); } catch (e) {}
  return { status: r.status, body };
}
(async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('tick crash guard present', src.includes('function tickInner()')
    && src.includes('tickErrorStreak'));
  try { fs.unlinkSync(DATA); } catch (e) {}
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250' },
      stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await api('GET', '/api/health')).body.ok) break; } catch (e) {}
      await sleep(100);
    }
    const health = (await api('GET', '/api/health')).body;
    check('health exposes tickErrorStreak', health.tickErrorStreak === 0,
      JSON.stringify(health));
    const j = (await api('POST', '/api/join', { name: 'MissionTest' })).body;
    check('join token issued', !!j.token);
    // Accept offers one by one; after each accept the board must offer
    // only content different from everything already accepted.
    const accepted = [];
    for (let round = 0; round < 3; round++) {
      const obs = (await api('GET', '/api/observe', null, j.token)).body;
      const offers = obs.missionOffers || [];
      check('round ' + round + ' board has 3 offers', offers.length === 3,
        JSON.stringify(offers.map(o => o.title)));
      const sigs = offers.map(sig);
      check('round ' + round + ' no duplicate offers',
        new Set(sigs).size === sigs.length, sigs.join(' | '));
      check('round ' + round + ' offers differ from accepted',
        sigs.every(s => !accepted.includes(s)),
        'accepted=' + accepted.join(','));
      if (!offers.length) break;
      await api('POST', '/api/action',
        { type: 'acceptMission', offerId: offers[0].id }, j.token);
      await sleep(200);
      const obs2 = (await api('GET', '/api/observe', null, j.token)).body;
      const missions = (obs2.self && obs2.self.missions) || obs2.missions || [];
      const msigs = missions.map(sig);
      check('round ' + round + ' accepted missions unique',
        new Set(msigs).size === msigs.length, msigs.join(' | '));
      accepted.length = 0; accepted.push(...msigs);
    }
    check('accepted 3 distinct missions', accepted.length === 3,
      accepted.join(' | '));
  } catch (e) {
    check('test completed', false, e.message);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAIL' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();

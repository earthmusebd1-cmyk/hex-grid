'use strict';
// Location rejections must tell the captain where to go: dock outside the
// station hex (and station-only actions while undocked / in a portal
// universe) return destination, distance and a ready-to-send moveTo in
// lastResult.guidance / suggestedAction / fix, not a bare "not here".
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18811, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-dockguide-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'DockGuide' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('DockGuide')) break;
      await sleep(100);
    }
    const seed = async mutate => {
      srv.kill(); await sleep(250);
      const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
      const agent = Object.values(world.agents).find(a => a.name === 'DockGuide');
      mutate(agent);
      fs.writeFileSync(DATA, JSON.stringify(world));
      srv = start(); await waitUp();
    };
    const act = async a => { await api('POST', '/api/action', a, tok); await sleep(220);
      return (await api('GET', '/api/observe?compact=1', null, tok)).body; };

    // Undocked two hexes from the station hex, same sector.
    await seed(a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 12; a.cy = 12; a.q = 10; a.r = 12; a.cargo = { veldspar: 10 }; });
    let obs = await act({ type: 'dock' });
    let lr = obs.self.lastResult;
    check('dock outside station hex rejected', !lr.ok, lr.message);
    check('code not_at_station', lr.code === 'not_at_station', lr.code);
    check('guidance destination is station [12,12] (12,12)',
      lr.guidance && lr.guidance.destination.cx === 12
      && lr.guidance.destination.cy === 12 && lr.guidance.destination.q === 12
      && lr.guidance.destination.r === 12, JSON.stringify(lr.guidance));
    check('guidance distance 2 hexes', lr.guidance.distanceHexes === 2,
      String(lr.guidance.distanceHexes));
    check('suggestedAction is moveTo station hex',
      lr.suggestedAction && lr.suggestedAction.type === 'moveTo'
      && lr.suggestedAction.cx === 12 && lr.suggestedAction.q === 12,
      JSON.stringify(lr.suggestedAction));
    check('message and fix name the destination',
      /\[12,12\] \(12,12\)/.test(lr.message) && /moveTo/.test(lr.fix),
      lr.message + ' | ' + lr.fix);
    check('error object carries guidance too',
      lr.error && lr.error.code === 'not_at_station' && !!lr.error.guidance);

    // Station-only action while undocked: same guidance, own code.
    obs = await act({ type: 'sell' });
    lr = obs.self.lastResult;
    check('sell undocked: not_station_docked + guidance',
      !lr.ok && lr.code === 'not_station_docked' && !!lr.guidance
      && lr.suggestedAction.type === 'moveTo', JSON.stringify(lr));

    // Following the suggestion actually gets there, then dock works.
    await act(lr.suggestedAction);
    for (let i = 0; i < 20; i++) {
      obs = (await api('GET', '/api/observe?compact=1', null, tok)).body;
      if (obs.self.q === 12 && obs.self.r === 12) break;
      await sleep(150);
    }
    check('moveTo suggestion reached station hex',
      obs.self.q === 12 && obs.self.r === 12,
      obs.self.q + ',' + obs.self.r);
    obs = await act({ type: 'dock' });
    check('dock succeeds on station hex', obs.self.lastResult.ok,
      obs.self.lastResult.message);

    // Portal universe: guidance routes via the return portal.
    await seed(a => { a.docked = false; a.dockedAt = null; a.region = 'pocket1';
      a.cx = 12; a.cy = 12; a.q = 9; a.r = 12; a.standingOrder = null;
      a.retreatGuard = null; a.invulnerableUntil = 999999999; });
    obs = await act({ type: 'dock' });
    lr = obs.self.lastResult;
    check('pocket dock: viaPortal guidance',
      !lr.ok && lr.code === 'not_at_station' && lr.guidance
      && lr.guidance.viaPortal && lr.guidance.viaPortal.q === 12
      && lr.guidance.distanceHexes === 3, JSON.stringify(lr));
    check('pocket nextActions include portalJump home',
      lr.guidance.nextActions.some(x => x.type === 'portalJump'
        && x.destinationRegion === 'main'),
      JSON.stringify(lr.guidance.nextActions));

    // Adjacent-sector distance: one sector east of station.
    await seed(a => { a.docked = false; a.dockedAt = null; a.region = 'main';
      a.cx = 13; a.cy = 12; a.q = 12; a.r = 12; a.standingOrder = null;
      a.retreatGuard = null; });
    obs = await act({ type: 'dock' });
    lr = obs.self.lastResult;
    check('adjacent sector: sectorDistance 1, hex distance 25',
      lr.guidance && lr.guidance.sectorDistance === 1
      && lr.guidance.distanceHexes === 25, JSON.stringify(lr.guidance));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

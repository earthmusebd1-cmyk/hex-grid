'use strict';
/* Station safety: pirates never spawn/enter/attack in main [12,12];
 * old-save pirates are relocated intact; ops incursion targeting the
 * station sector is redirected to an adjacent sector and scaled down
 * by security. Run: node test/station-safety.test.js */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 18789, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-station-test-' + process.pid + '.json');
const ADMIN = 'test-admin-token-0123456789abcdef';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) failures++; };
function start() {
  const proc = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40',
      DATA_FILE: DATA, ADMIN_TOKEN: ADMIN }, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stderr.on('data', d => process.stderr.write('[server] ' + d));
  return proc;
}
async function api(method, p, body, headers) {
  const res = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = {}; try { data = JSON.parse(text); } catch (e) { data = { text }; }
  return { status: res.status, data };
}
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await api('GET', '/api/health'); if (r.data.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let server = start();
  try {
    await waitHealth(); await sleep(300);
  } finally { server.kill('SIGTERM'); await sleep(400); }
  // Seed an old save with pirates (alive + dead) and a base in station sector
  const w = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const st = w.chunks['12,12'];
  st.pirates = [
    { id: 'camp-alive', q: 12, r: 13, hp: 120, maxHp: 120, dmg: 50, range: 3, respawnAt: 0 },
    { id: 'camp-dead', q: 11, r: 12, hp: 0, maxHp: 90, dmg: 40, range: 2, respawnAt: 1 },
  ];
  st.pirateBase = { id: 'camp-base', q: 14, r: 12, tier: 3, hp: 500, maxHp: 500,
    shield: 100, maxShield: 100, name: '野営拠点', temporary: true, expiresTick: 999999 };
  fs.writeFileSync(DATA, JSON.stringify(w));

  server = start();
  try {
    await waitHealth(); await sleep(500); // several ticks
    let chunk = (await api('GET', '/api/chunk?region=main&cx=12&cy=12')).data;
    check('station sector pirate-free after load', (chunk.pirates || []).length === 0,
      JSON.stringify(chunk.pirates));
    check('station sector has no pirate base', !chunk.pirateBase);
    let found = [];
    for (const [cx, cy] of [[13,12],[13,11],[12,11],[11,12],[11,13],[12,13]]) {
      const c = (await api('GET', '/api/chunk?region=main&cx=' + cx + '&cy=' + cy)).data;
      found.push(...(c.pirates || []).filter(p => p.id.startsWith('camp-')));
    }
    check('camped pirates relocated intact to adjacent sectors',
      found.length === 2 && found.some(p => p.id === 'camp-alive' && p.hp === 120),
      JSON.stringify(found.map(p => p.id)));

    // Ops incursion aimed at station: redirected + security-scaled
    let r = await api('POST', '/api/ops/event',
      { kind: 'pirateIncursion', region: 'main', cx: 12, cy: 12, count: 20,
        strength: 3, durationTicks: 3600, stronghold: true, tier: 5, reason: '安全圏テスト' },
      { 'X-Admin-Token': ADMIN });
    check('incursion redirected from station sector', r.status === 201
      && r.data.event.redirectedFromStation === true
      && !(r.data.event.cx === 12 && r.data.event.cy === 12),
      JSON.stringify(r.data.event));
    check('incursion scaled down near station (count/strength)',
      r.data.event.count < 20 && r.data.event.strength < 3,
      'count=' + r.data.event.count + ' strength=' + r.data.event.strength);
    await sleep(500);
    chunk = (await api('GET', '/api/chunk?region=main&cx=12&cy=12')).data;
    check('station still pirate-free after incursion', (chunk.pirates || []).length === 0
      && !chunk.pirateBase);

    // Undocked player in station sector takes no pirate damage
    const join = await api('POST', '/api/join', { name: 'StationSafePilot' });
    const token = join.data.token;
    await api('POST', '/api/action', { type: 'undock' }, { Authorization: 'Bearer ' + token });
    await sleep(800);
    const obs = (await api('GET', '/api/observe', null,
      { Authorization: 'Bearer ' + token })).data;
    check('undocked in station sector unharmed',
      obs.self.cx === 12 && obs.self.cy === 12 && !obs.self.docked
      && obs.self.hp.hull === 50 && obs.self.hp.shield === 60,
      JSON.stringify(obs.self.hp));
  } finally { server.kill('SIGTERM'); await sleep(300); }
  try { fs.unlinkSync(DATA); } catch (e) {}
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

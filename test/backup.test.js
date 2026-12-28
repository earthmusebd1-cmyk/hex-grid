'use strict';
// Automatic rotating backups: hourly keep 24 / daily keep 7, atomic write,
// prune only own pattern, due-ness from mtime (no boot spam), ops status,
// and a backup actually restores into a bootable world.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18794, BASE = 'http://127.0.0.1:' + PORT;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-backup-'));
const DATA = path.join(DIR, 'world.json');
const BDIR = path.join(DIR, 'backups');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, headers) {
  const r = await fetch(BASE + p, { method: m, headers: headers || {} });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
function start(extraEnv) {
  return spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '50', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250',
      ADMIN_TOKEN: 'test-admin', ...(extraEnv || {}) },
      stdio: 'ignore' });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { if ((await api('GET', '/api/health')).body.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
const list = kind => fs.existsSync(BDIR)
  ? fs.readdirSync(BDIR).filter(f => f.startsWith('world-' + kind + '-')) : [];

(async () => {
  // Pre-seed 30 old hourly + 10 old daily + one foreign file that must survive.
  fs.mkdirSync(BDIR, { recursive: true });
  const old = new Date(Date.now() - 3 * 3600 * 1000);
  const older = new Date(Date.now() - 3 * 86400 * 1000);
  for (let i = 0; i < 30; i++) {
    const f = path.join(BDIR, 'world-hourly-20260101-0000' + String(i).padStart(2, '0') + '-t' + i + '.json');
    fs.writeFileSync(f, '{}'); fs.utimesSync(f, old, old);
  }
  for (let i = 0; i < 10; i++) {
    const f = path.join(BDIR, 'world-daily-20260101-0000' + String(i).padStart(2, '0') + '-t' + i + '.json');
    fs.writeFileSync(f, '{}'); fs.utimesSync(f, older, older);
  }
  fs.writeFileSync(path.join(BDIR, 'keep-me.txt'), 'foreign');

  let srv = start({ BACKUP_CHECK_MS: '300', BACKUP_HOURLY_MS: '1000' });
  try {
    await waitUp(); await sleep(400);
    check('hourly pruned to 24', list('hourly').length === 24, String(list('hourly').length));
    check('daily pruned to 7', list('daily').length === 7, String(list('daily').length));
    check('foreign file untouched', fs.existsSync(path.join(BDIR, 'keep-me.txt')));
    check('no tmp leftovers', !fs.readdirSync(BDIR).some(f => f.endsWith('.tmp')));

    const newest = list('hourly').sort().pop();
    const w = JSON.parse(fs.readFileSync(path.join(BDIR, newest), 'utf8'));
    check('backup is a valid world', typeof w.tick === 'number' && !!w.agents && !!w.chunks,
      'tick=' + w.tick);

    const noAuth = await api('GET', '/api/ops/backups');
    check('ops backups requires admin', noAuth.status === 401, String(noAuth.status));
    const st = await api('GET', '/api/ops/backups', { 'x-admin-token': 'test-admin' });
    check('ops backups status', st.status === 200 && st.body.enabled === true
      && st.body.hourly.keep === 24 && st.body.daily.keep === 7
      && st.body.hourly.count === 24 && !!st.body.hourly.latest.file,
      JSON.stringify(st.body.hourly));
    const metrics = await api('GET', '/api/ops/metrics', { 'x-admin-token': 'test-admin' });
    check('metrics includes backups', !!(metrics.body.backups && metrics.body.backups.daily));

    // Short hourly interval: more snapshots appear, still capped at 24.
    const before = list('hourly').length;
    await sleep(2300);
    check('hourly rotation continues, capped', list('hourly').length === 24
      && list('hourly').sort().pop() !== newest, 'before=' + before);

    // Restart: newest is recent, so no boot-spam duplicate beyond rotation.
    srv.kill(); await sleep(300);
    const countAtKill = list('hourly').length;
    srv = start({ BACKUP_CHECK_MS: '60000', BACKUP_HOURLY_MS: '3600000' });
    await waitUp(); await sleep(400);
    check('restart does not spam backup', list('hourly').length === countAtKill,
      countAtKill + ' -> ' + list('hourly').length);
    srv.kill(); await sleep(300);

    // Restore: copy newest daily over a fresh data file and boot from it.
    const daily = list('daily').sort().pop();
    fs.copyFileSync(path.join(BDIR, daily), DATA);
    srv = start({ BACKUP_ENABLED: '0' });
    await waitUp();
    const health = await api('GET', '/api/health');
    check('restored backup boots', health.body.ok === true, 'tick=' + health.body.tick);
    const st2 = await api('GET', '/api/ops/backups', { 'x-admin-token': 'test-admin' });
    check('BACKUP_ENABLED=0 reported', st2.body.enabled === false);
  } finally {
    srv.kill();
    fs.rmSync(DIR, { recursive: true, force: true });
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

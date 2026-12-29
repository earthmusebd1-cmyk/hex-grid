'use strict';
// Own-ship status panel: paired spectators see their ship's HP/cap/cargo
// bars, cash/assets, location, standing-order progress, fitting (weapon
// slots + auto turret) and skill queue in a foldable side-panel section,
// refreshed every tick (1s). Display-only: no browser ship control, and
// the private fields never leak into public state.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18843, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-own-ship-' + process.pid + '.json');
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

(async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  check('own-ship section is foldable, open by default',
    html.includes('data-fold="ownship"') && html.includes('data-fold-default="open"'));
  check('panel renderer + order summary present',
    html.includes('ownOrderHtml') && html.includes('ownBars') && html.includes('ownGrid'));
  check('paired observe refreshes every tick (1s)',
    html.includes('specFetch(); }, 1000)'));
  check('build tag ui-20261229g', html.includes('ui-20261229g'));

  try { fs.unlinkSync(DATA); } catch (e) {}
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '200' },
      stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await api('GET', '/api/health')).body.ok) break; } catch (e) {}
      await sleep(100);
    }
    const join = await api('POST', '/api/join', { name: 'PanelTest' });
    const tok = join.body.token;
    check('join token issued', !!tok);

    // Give the ship a standing order so progress fields exist.
    await api('POST', '/api/action',
      { type: 'loopOrder', cx: 12, cy: 11, maxCycles: 3 }, tok);
    await sleep(300);

    const pair = await api('POST', '/api/pairing-code', {}, tok);
    const code = pair.body.code || pair.body.pairingCode;
    check('pairing code issued', !!code, JSON.stringify(pair.body).slice(0, 120));
    const link = await api('POST', '/api/spectator/link', { code });
    const specTok = link.body.spectatorToken;
    check('spectator linked', !!specTok);

    const obs = (await api('GET', '/api/spectator/observe', null, specTok)).body;
    const me = obs.self || {};
    check('self has ship name/class + location',
      !!me.shipName && !!me.shipClass && Number.isFinite(me.cx)
      && Number.isFinite(me.cy) && 'docked' in me);
    check('self has HP + cap + cargo for bars',
      me.hp && Number.isFinite(me.hp.shield) && Number.isFinite(me.hp.armor)
      && Number.isFinite(me.hp.hull) && Number.isFinite(me.cap)
      && me.shipStats && (me.shipStats.shieldMax || me.shipStats.shield) > 0
      && Number.isFinite(me.cargo) && me.cargoMax > 0);
    check('self has cash + assets',
      Number.isFinite(me.isk) && Number.isFinite(me.assets));
    check('self has standing order progress',
      me.standingOrder && me.standingOrder.type === 'loopOrder'
      && Number.isFinite(me.standingOrder.cyclesDone)
      && Number.isFinite(me.standingOrder.maxCycles)
      && !!me.standingOrder.phase,
      JSON.stringify(me.standingOrder).slice(0, 160));
    check('self has fitting weapon slots + auto turret flag',
      me.fitting && me.fitting.weaponSlots
      && Number.isFinite(me.fitting.weaponSlots.capacity)
      && Array.isArray(me.fitting.modules)
      && 'autoTurret' in (me.shipStats || {}));
    check('self has skill queue with remaining ticks',
      obs.skills && Array.isArray(obs.skills.queue)
      && obs.skills.queue.every(q => Number.isFinite(q.remainingTicks)));
    check('self has lastResult for stop reason display',
      'lastResult' in me);

    // Private panel fields must not leak into public state.
    const pub = await api('GET', '/api/state');
    check('public state has no cargoDetail/standingOrder/lastResult',
      !pub.text.includes('cargoDetail') && !pub.text.includes('"standingOrder":')
      && !pub.text.includes('lastResult'));
    const unauth = await api('GET', '/api/spectator/observe');
    check('spectator observe requires pairing token', unauth.status === 401);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

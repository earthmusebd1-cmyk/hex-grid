'use strict';
/* Codex + skill tree: /api/codex public catalog, authenticated progress,
 * observe/join links, spectator modal hooks. Run: node test/codex.test.js */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 18793, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-codex-test-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) failures++; };
async function api(method, p, body, token) {
  const res = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = {}; try { data = JSON.parse(text); } catch (e) { data = { text }; }
  return { status: res.status, data, text };
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40',
      DATA_FILE: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    for (let i = 0; i < 100; i++) {
      try { const r = await api('GET', '/api/health'); if (r.data.ok) break; } catch (e) {}
      await sleep(100);
    }
    const pub = await api('GET', '/api/codex');
    check('codex public 200', pub.status === 200);
    const d = pub.data;
    check('all categories present', ['ships','modules','ores','minerals',
      'pirates','strongholds','planets','skills']
      .every(k => Array.isArray(d[k]) && d[k].length > 0),
      d.categories.map(k => k + ':' + d[k].length).join(' '));
    check('ships 5 / ores 8 / minerals 7 / planets 5',
      d.ships.length === 5 && d.ores.length === 8
      && d.minerals.length === 7 && d.planets.length === 5);
    check('every entry has where', d.categories.every(k =>
      d[k].every(e => typeof e.where === 'string' && e.where.length > 0)));
    const dest = d.ships.find(s => s.id === 'destroyer');
    check('destroyer stats/price/req', dest.price === 6000
      && dest.baseStats.dmg === 30 && dest.skillReq.skillId === 'destroyerPiloting');
    const adv = d.modules.find(m => m.id === 'largeRailgun2');
    check('advanced weapon not in shop, BPC source',
      adv.shopAvailable === false && adv.where.includes('BPC'));
    const ore = d.ores.find(o => o.id === 'hemorphite');
    check('ore refine/respawn/where', ore.refineYieldPer100m3.megacyte === 30
      && ore.respawnTicks === 14400 && ore.minSectorDistance === 9);
    check('pirate bands + stronghold tiers',
      d.pirates.every(p => p.bands.length >= 3)
      && d.strongholds.length === 5 && d.strongholds[4].bounty === 128000);
    check('public codex has no captain progress', d.captain === null
      && d.skills.every(s => s.level === null));
    const tree = d.skillTree;
    check('skill tree categories+edges', tree.categories.length >= 5
      && tree.edges.some(e => e.from === 'mining' && e.to === 'refining' && e.level === 2));
    const mining = d.skills.find(s => s.id === 'mining');
    check('skill train times/unlocks', mining.trainTicksByLevel[0] === 60
      && mining.unlocks.some(u => u.skillId === 'astrogeology'));

    const join = await api('POST', '/api/join', { name: 'CodexAlice' });
    check('join response links codex', join.data.codex === '/api/codex');
    const tok = join.data.token;
    const auth = await api('GET', '/api/codex', null, tok);
    check('authenticated codex has captain', auth.data.captain
      && auth.data.captain.name === 'CodexAlice');
    const m2 = auth.data.skills.find(s => s.id === 'mining');
    check('skill progress fields', m2.level === 0 && m2.injected === true
      && m2.nextLevel === 1 && m2.nextTrainTicks === 60);
    const obs = await api('GET', '/api/observe?compact=1', null, tok);
    check('observe links codex', obs.data.links
      && obs.data.links.codex === '/api/codex');

    // linked spectator token also gets progress
    const pair = await api('POST', '/api/pairing-code', {}, tok);
    const link = await api('POST', '/api/spectator/link', { code: pair.data.code });
    const spec = await api('GET', '/api/codex', null, link.data.spectatorToken);
    check('spectator codex has progress', spec.data.captain
      && spec.data.captain.name === 'CodexAlice');

    const html = (await api('GET', '/')).text;
    check('spectator codex modal + buttons + search',
      html.includes('id="btnCodex"') && html.includes('id="btnSkillTree"')
      && html.includes('id="codexOverlay"') && html.includes('id="codexSearch"')
      && html.includes('/api/codex'));
    check('mobile fullscreen codex css', html.includes('#codexCard{height:100dvh'));
    check('tracked overlay toggle persisted/keyboard/mobile button',
      html.includes('id="btnTrackedOverlay"')
      && html.includes("localStorage.setItem('hexgrid.trackedOverlay'")
      && html.includes("e.key === 'o'") && html.includes('showTrackedOverlay'));
  } finally {
    server.kill('SIGTERM');
    await sleep(200);
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})();

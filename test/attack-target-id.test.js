'use strict';
// attack targetId normalization: the embedded tutorial writes pirate
// targets as "pirate:<id>" while observe exposes raw ids (pir-…), so a
// captain following the tutorial got a misleading "no enemy in range".
// Now pirate:/agent:/structure: prefixes are stripped (attack and the
// attackTarget standing order), and an unknown id is rejected with
// code target_not_found naming the id and listing this sector's pirate
// ids — without consuming capacitor or portal-jump invulnerability.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18797, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-atkid-' + process.pid + '.json');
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
    const j = (await api('POST', '/api/join', { name: 'AtkIdTest' })).body;
    const tok = j.token;
    check('join token issued', !!tok);

    // non-string targetId is a shape error, not a silent miss
    let r = await api('POST', '/api/action', { type: 'attack', targetId: 42 }, tok);
    check('numeric targetId rejected at queue time', r.status === 400
      && /targetId must be a string/.test(JSON.stringify(r.body)),
      JSON.stringify(r.body));

    // Seed: undocked in [11,12] next to a tough pirate, full capacitor,
    // portal-jump invulnerability active (unknown ids must not end it).
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA)
        && fs.readFileSync(DATA, 'utf8').includes('AtkIdTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(300);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'AtkIdTest');
    agent.cx = 11; agent.cy = 12; agent.q = 12; agent.r = 12;
    agent.docked = false; agent.dockedAt = null; agent.cap = 999;
    agent.invulnerableUntil = (world.tick || 0) + 100000;
    agent.visited = ['12,12', '11,12'];
    if (!world.chunks['11,12']) world.chunks['11,12'] = {
      cx: 11, cy: 12, type: 'ベルト', ores: [], pirates: [], rocks: [],
      gasClouds: [], wrecks: [] };
    world.chunks['11,12'].pirates = [
      { id: 'pir-atk-1', q: 13, r: 12, hp: 500, maxHp: 500, dmg: 1, range: 2, respawnAt: 0 },
      { id: 'pir-atk-dead', q: 11, r: 12, hp: 0, maxHp: 500, dmg: 1, range: 2, respawnAt: 999999999 },
    ];
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();

    const act = async a => {
      const q = await api('POST', '/api/action', a, tok);
      await sleep(220);
      const obs = (await api('GET', '/api/observe', null, tok)).body;
      return { q, obs, lr: obs.self && obs.self.lastResult };
    };
    const pirateHp = obs => {
      const p = (obs.chunk.pirates || []).find(x => x.id === 'pir-atk-1');
      return p ? p.hp : null;
    };

    // unknown id: distinct error, candidates listed, nothing consumed
    let out = await act({ type: 'attack', targetId: 'pirate:no-such-pirate' });
    check('unknown pirate: id -> target_not_found', out.lr && !out.lr.ok
      && out.lr.code === 'target_not_found' && out.lr.field === 'targetId'
      && /no-such-pirate/.test(out.lr.message)
      && !/射程内に敵がいない/.test(out.lr.message),
      JSON.stringify(out.lr));
    check('unknown id lists sector pirate ids + suggestedAction',
      Array.isArray(out.lr.pirateIds) && out.lr.pirateIds.includes('pir-atk-1')
      && out.lr.suggestedAction
      && out.lr.suggestedAction.targetId === 'pir-atk-1',
      JSON.stringify(out.lr));
    check('unknown id does not damage the pirate', pirateHp(out.obs) === 500,
      'hp=' + pirateHp(out.obs));

    // dead pirate and bare prefix get their own reasons
    out = await act({ type: 'attack', targetId: 'pirate:pir-atk-dead' });
    check('dead pirate reported as already destroyed', out.lr && !out.lr.ok
      && out.lr.code === 'target_not_found' && /撃破済み/.test(out.lr.message),
      JSON.stringify(out.lr));
    out = await act({ type: 'attack', targetId: 'pirate:' });
    check('bare prefix reported as empty targetId', out.lr && !out.lr.ok
      && out.lr.code === 'target_not_found' && /空/.test(out.lr.message),
      JSON.stringify(out.lr));

    // the tutorial form now hits
    out = await act({ type: 'attack', targetId: 'pirate:pir-atk-1' });
    check('pirate:<id> attack hits', out.lr && out.lr.ok
      && pirateHp(out.obs) < 500,
      JSON.stringify(out.lr) + ' hp=' + pirateHp(out.obs));

    // raw id still hits
    const hpBefore = pirateHp(out.obs);
    out = await act({ type: 'attack', targetId: 'pir-atk-1' });
    check('raw id attack still hits', out.lr && out.lr.ok
      && pirateHp(out.obs) < hpBefore,
      JSON.stringify(out.lr) + ' hp=' + pirateHp(out.obs));

    // attackTarget standing order normalizes too
    out = await act({ type: 'attackTarget', targetId: 'pirate:pir-atk-1' });
    check('attackTarget stores normalized id', out.lr && out.lr.ok
      && out.obs.self.standingOrder
      && out.obs.self.standingOrder.targetId === 'pir-atk-1',
      JSON.stringify(out.obs.self.standingOrder));
    out = await act({ type: 'stopOrder' });
    check('stopOrder clears it', out.lr && out.lr.ok, JSON.stringify(out.lr));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

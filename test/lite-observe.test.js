'use strict';
// Lite observe (GET /api/observe?lite=1, ~5KB target): the LLM policy-loop
// view. compact observe is ~77KB in a fresh world (~20k LLM tokens); lite
// must stay one-digit KB with self/surroundings/nextStep/lastResult/
// warnings/links only, no catalogs.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18801, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-lite-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t, headers) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}), ...(headers || {}) },
    body: b ? JSON.stringify(b) : undefined });
  const text = await r.text();
  let body = {}; try { body = JSON.parse(text); } catch (e) {}
  return { status: r.status, body, text, headers: r.headers };
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250' },
      stdio: 'ignore' });
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await api('GET', '/api/health')).body.ok) break; } catch (e) {}
      await sleep(100);
    }
    const j = await api('POST', '/api/join', { name: 'LiteTest' });
    check('join ok', j.status === 201, JSON.stringify(j.body.error || ''));
    check('join guidance recommends lite for LLM loop',
      j.body.observeLite === '/api/observe?lite=1'
      && /lite=1/.test(j.body.observeGuidance || ''),
      JSON.stringify(j.body.observeGuidance || ''));
    const tok = j.body.token;
    await sleep(200);

    const lite = await api('GET', '/api/observe?lite=1', null, tok);
    const compact = await api('GET', '/api/observe?compact=1', null, tok);
    const liteBytes = Buffer.byteLength(lite.text);
    const compactBytes = Buffer.byteLength(compact.text);
    console.log('lite bytes=' + liteBytes + ' compact bytes=' + compactBytes);
    check('lite 200 + lite flag', lite.status === 200 && lite.body.lite === true);
    check('lite ~5KB target (<=6KB fresh world)', liteBytes <= 6144, liteBytes + ' bytes');
    check('lite far smaller than compact (<1/4)', liteBytes * 4 < compactBytes,
      liteBytes + ' vs ' + compactBytes);
    const b = lite.body;
    check('self essentials', b.self && b.self.name === 'LiteTest'
      && b.self.shipClass === 'frigate' && b.self.docked === true
      && typeof b.self.isk === 'number' && b.self.hp && b.self.hpMax
      && typeof b.self.cargoMax === 'number' && 'lastResult' in b.self
      && 'standingOrder' in b.self && 'retreatGuard' in b.self);
    check('surroundings summary with caps', b.surroundings
      && b.surroundings.cx === 12 && b.surroundings.cy === 12
      && Array.isArray(b.surroundings.ores) && b.surroundings.ores.length <= 5
      && Array.isArray(b.surroundings.pirates) && b.surroundings.pirates.length <= 6
      && Array.isArray(b.surroundings.agents) && b.surroundings.agents.length <= 5
      && b.surroundings.station && b.surroundings.planet);
    check('tutorial nextStep + warnings + links',
      b.tutorial && b.tutorial.nextStep && b.tutorial.nextStep.id
      && b.tutorial.nextStep.provenance.source === 'server'
      && Array.isArray(b.warnings)
      && b.links.lite === '/api/observe?lite=1'
      && b.links.compact === '/api/observe?compact=1'
      && b.links.codex === '/api/codex');
    check('no catalogs / heavy sections in lite',
      !('fittingCatalog' in b) && !('marketBook' in b) && !('contracts' in b)
      && !('commissions' in b) && !('skills' in b) && !('chunk' in b)
      && !('corps' in b) && !('territories' in b));

    // lastResult shows up in lite after an action executes
    const act = await api('POST', '/api/action',
      { type: 'wait', clientActionId: 'lite-wait-1' }, tok);
    check('wait queued', act.status === 202, JSON.stringify(act.body));
    await sleep(250);
    const lite2 = await api('GET', '/api/observe?lite=1', null, tok);
    check('lite lastResult after action', lite2.body.self.lastResult
      && lite2.body.self.lastResult.ok === true,
      JSON.stringify(lite2.body.self.lastResult));
    check('lite still <=6KB after action',
      Buffer.byteLength(lite2.text) <= 6144, Buffer.byteLength(lite2.text) + ' bytes');

    // diff + ETag work in lite mode too
    const etag = lite2.headers.get('etag');
    check('lite ETag present', !!etag, String(etag));
    const notMod = await api('GET', '/api/observe?lite=1', null, tok,
      { 'If-None-Match': etag });
    // tick may have advanced between calls; 304 or a fresh 200 are both fine,
    // but a 304 must have an empty body
    check('lite If-None-Match handled', notMod.status === 304
      ? notMod.text === '' : notMod.status === 200, String(notMod.status));
    await sleep(150);
    const diff = await api('GET',
      '/api/observe?lite=1&sinceTick=' + lite2.body.tick, null, tok);
    check('lite sinceTick diff or full fallback',
      diff.body.diff === true || diff.body.diff === false,
      JSON.stringify({ diff: diff.body.diff, changed: diff.body.changed }));
    if (diff.body.diff === true)
      check('lite diff smaller than full lite',
        Buffer.byteLength(diff.text) < Buffer.byteLength(lite2.text),
        Buffer.byteLength(diff.text) + ' vs ' + Buffer.byteLength(lite2.text));

    const unauth = await api('GET', '/api/observe?lite=1');
    check('lite without token 401', unauth.status === 401
      && unauth.body.code === 'unauthorized');

    const tut = await api('GET', '/tutorial.md', null, tok);
    check('tutorial recommends lite', /observe\?lite=1/.test(tut.text));
    const tutEn = await api('GET', '/tutorial.md?lang=en', null, tok);
    check('english tutorial recommends lite', /observe\?lite=1/.test(tutEn.text));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

'use strict';
/* Agent tutorial curriculum: basic 6 rewarded steps unchanged, chapter
 * milestones after that are server-judged with no reward, guide served at
 * /tutorial.md and /api/tutorial. Run: node test/tutorial.test.js */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 18790, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-tutorial-test-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) failures++; };
async function api(method, p, body, token, extraHeaders) {
  const res = await fetch(BASE + p, { method,
    headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(extraHeaders || {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data = {}; try { data = JSON.parse(text); } catch (e) { data = { text }; }
  return { status: res.status, data, text, type: res.headers.get('content-type') || '',
    lang: res.headers.get('content-language') || '' };
}
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await api('GET', '/api/health'); if (r.data.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
async function act(token, action) {
  await api('POST', '/api/action', action, token);
  await sleep(160); // tick 40ms: execution + observe
  return (await api('GET', '/api/observe?compact=1', null, token)).data;
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40',
      DATA_FILE: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    await waitHealth();
    const join = await api('POST', '/api/join', { name: 'TutorialPilot' });
    const token = join.data.token, tut = join.data.tutorial;
    check('join tutorial: basic 6 + curriculum chapters',
      tut.nextStep.id === 'mine' && tut.basicTotalSteps === 6
      && tut.totalSteps > 20 && tut.basicDone === false
      && tut.chapters.length >= 8 && tut.guideUrl === '/tutorial.md'
      && join.data.tutorialGuide === '/tutorial.md',
      'total=' + tut.totalSteps + ' chapters=' + tut.chapters.length);
    check('curriculum steps pay no reward',
      tut.steps.slice(6).every(s => s.rewardCr === 0)
      && tut.steps.slice(0, 6).reduce((n, s) => n + s.rewardCr, 0) === 800);

    const md = await api('GET', '/tutorial.md');
    check('/tutorial.md serves markdown guide', md.status === 200
      && md.type.includes('text/markdown') && md.text.includes('方針ループ')
      && md.text.includes('ポータル宇宙') && md.text.includes('精錬'));
    let obs = (await api('GET', '/api/observe?compact=1', null, token)).data;
    check('unauthenticated guide read does not complete readGuide',
      !obs.tutorial.steps.find(s => s.id === 'readGuide').completed);

    const guide = await api('GET', '/api/tutorial', null, token);
    check('/api/tutorial JSON with chapters + progress', guide.status === 200
      && guide.data.chapters.length >= 8 && guide.data.markdown.includes('Hex Grid')
      && guide.data.progress.steps.find(s => s.id === 'readGuide').completed,
      JSON.stringify(guide.data.progress && guide.data.progress.nextStep));

    const pairing = await api('POST', '/api/pairing-code', {}, token);
    obs = (await api('GET', '/api/observe?compact=1', null, token)).data;
    check('pairing code step server-judged', pairing.status === 201
      && obs.tutorial.steps.find(s => s.id === 'pairingCode').completed);

    obs = await act(token, { type: 'chat', channel: 'global', message: 'チュートリアル進行中' });
    check('report chat step server-judged',
      obs.tutorial.steps.find(s => s.id === 'reportChat').completed
      && obs.tutorial.rewardedCr === 0, 'rewarded=' + obs.tutorial.rewardedCr);

    obs = await act(token, { type: 'placeOrder', side: 'buy', itemType: 'veldspar', price: 1, qty: 1 });
    check('market order step server-judged',
      obs.tutorial.steps.find(s => s.id === 'marketOrder').completed,
      obs.self.lastResult && obs.self.lastResult.message);

    obs = await act(token, { type: 'createFleet', name: 'チュートリアル艦隊' });
    check('fleet step server-judged',
      obs.tutorial.steps.find(s => s.id === 'fleet').completed
      && obs.tutorial.nextStep && obs.tutorial.nextStep.chapterTitle,
      JSON.stringify(obs.tutorial.nextStep));

    // --- English tutorial (lang query / Accept-Language / stored lang) ---
    const mdEn = await api('GET', '/tutorial.md?lang=en');
    check('english guide via ?lang=en', mdEn.status === 200 && mdEn.lang === 'en'
      && mdEn.text.includes('Agent Tutorial') && mdEn.text.includes('policy loop')
      && mdEn.text.includes('Retreat and') && mdEn.text.includes('Insurance')
      && !mdEn.text.includes('方針ループ'));
    const mdAccept = await api('GET', '/tutorial.md', null, null,
      { 'Accept-Language': 'fr-FR, en-US;q=0.9, ja;q=0.5' });
    check('english guide via Accept-Language', mdAccept.lang === 'en'
      && mdAccept.text.includes('Agent Tutorial'));
    const mdJaWins = await api('GET', '/tutorial.md?lang=ja', null, null,
      { 'Accept-Language': 'en-US' });
    check('?lang=ja beats Accept-Language', mdJaWins.lang === 'ja'
      && mdJaWins.text.includes('方針ループ'));
    const apiEn = await api('GET', '/api/tutorial?lang=en');
    check('/api/tutorial?lang=en localized chapters/steps/markdown',
      apiEn.data.lang === 'en' && apiEn.data.guideUrl === '/tutorial.md?lang=en'
      && apiEn.data.chapters[0].title === 'Basics'
      && apiEn.data.chapters[0].steps[0].title === 'Mine ore'
      && apiEn.data.markdown.includes('Portal universes'));
    const joinEn = await api('POST', '/api/join', { name: 'EnglishPilot', lang: 'en' });
    check('join lang=en: english tutorial + guide link + warning',
      joinEn.data.lang === 'en' && joinEn.data.tutorialGuide === '/tutorial.md?lang=en'
      && joinEn.data.tutorial.lang === 'en'
      && joinEn.data.tutorial.nextStep.title === 'Mine ore'
      && joinEn.data.tutorial.nextStep.hint.includes('undock')
      && joinEn.data.tutorial.warnings.some(w => w.code === 'portal-frigate'
        && w.message.includes('very likely get you sunk')),
      JSON.stringify(joinEn.data.tutorial.nextStep));
    const obsEn = (await api('GET', '/api/observe?compact=1', null, joinEn.data.token)).data;
    check('stored lang persists in observe links/warnings',
      obsEn.links.tutorial === '/tutorial.md?lang=en'
      && obsEn.tutorial.nextStep.chapterTitle === 'Basics'
      && obsEn.warnings[0].message.includes('frigate'));
    const joinAccept = await api('POST', '/api/join', { name: 'AcceptPilot' }, null,
      { 'Accept-Language': 'en-GB' });
    check('join via Accept-Language en', joinAccept.data.lang === 'en'
      && joinAccept.data.tutorial.nextStep.title === 'Mine ore');
    const obsZh = (await api('GET', '/api/observe?compact=1&lang=zh', null, joinEn.data.token)).data;
    check('observe ?lang=zh switches steps/warnings (guide body still ja)',
      obsZh.tutorial.lang === 'zh' && obsZh.tutorial.nextStep.title === '开采矿石'
      && obsZh.warnings[0].message.includes('护卫舰'));
    const apiZh = await api('GET', '/api/tutorial?lang=zh');
    check('/api/tutorial?lang=zh declares guideLanguage ja',
      apiZh.data.lang === 'zh' && apiZh.data.guideLanguage === 'ja'
      && apiZh.data.chapters[0].steps[0].title === '开采矿石');
    const obsBack = (await api('GET', '/api/observe?compact=1&lang=en', null, joinEn.data.token)).data;
    check('observe ?lang=en switches back', obsBack.tutorial.lang === 'en');
  } finally { server.kill('SIGTERM'); await sleep(300); }
  try { fs.unlinkSync(DATA); } catch (e) {}
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

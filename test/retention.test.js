'use strict';
// Retention: daily orders (3 rotating, season points + badges, no CR),
// streak/activity days, return briefing in lite/resume after absence,
// idle nudge DM from the ops captain (in-game only, cooldown-limited).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18802, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-retention-' + process.pid + '.json');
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
async function until(fn, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    let v = null; try { v = await fn(); } catch (e) {}
    if (v) return v;
    await sleep(200);
  }
  console.log('TIMEOUT waiting: ' + label);
  return null;
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '10', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250',
      RETENTION_DAY_TICKS: '240', RETURN_BRIEFING_TICKS: '40',
      IDLE_NUDGE_TICKS: '80', IDLE_NUDGE_COOLDOWN_TICKS: '100000' },
      stdio: 'ignore' });
  try {
    await until(async () => (await api('GET', '/api/health')).body.ok, 10000, 'health');
    const ops = await api('POST', '/api/join', { name: '運営船長ミューズ' });
    check('ops captain joins', ops.status === 201);
    const j = await api('POST', '/api/join', { name: 'RetentionTest' });
    check('join ok', j.status === 201, JSON.stringify(j.body.error || ''));
    const tok = j.body.token;

    const lite = await api('GET', '/api/observe?lite=1', null, tok);
    const ret = lite.body.retention;
    check('lite has retention with 3 daily orders', !!ret
      && Array.isArray(ret.orders) && ret.orders.length === 3
      && ret.orders.every(o => o.kind && o.target > 0 && o.points === 10
        && !('rewardCr' in o)), JSON.stringify(ret && ret.orders));
    check('no CR reward note', /CRなし|no CR/.test(ret.note || ''));
    check('streak starts 0, no briefing on first visit',
      ret.streak === 0 && lite.body.returnBriefing === null);
    check('lite still small with retention', Buffer.byteLength(lite.text) <= 7168,
      Buffer.byteLength(lite.text) + ' bytes');

    // activity -> streak day 1
    await api('POST', '/api/action', { type: 'wait' }, tok);
    const lite2 = await until(async () => {
      const l = await api('GET', '/api/observe?lite=1', null, tok);
      return l.body.retention && l.body.retention.streak === 1
        && l.body.retention.activeToday ? l : null;
    }, 5000, 'streak 1');
    check('action starts streak (1 day, activeToday)', !!lite2);

    // complete the explore order via standing order to an adjacent sector
    await api('POST', '/api/action', { type: 'undock' }, tok);
    await sleep(300);
    await api('POST', '/api/action',
      { type: 'moveTo', cx: 11, cy: 12, q: 12, r: 12 }, tok);
    const doneLite = await until(async () => {
      const l = await api('GET', '/api/observe?lite=1', null, tok);
      const o = l.body.retention.orders.find(x => x.kind === 'explore');
      return o && o.done ? l : null;
    }, 15000, 'explore order done');
    check('daily order completes (explore)', !!doneLite,
      doneLite && JSON.stringify(doneLite.body.retention.orders));
    if (doneLite) {
      check('points + seasonPoints awarded, badges array present',
        doneLite.body.retention.points >= 10
        && doneLite.body.retention.seasonPoints >= 10
        && Array.isArray(doneLite.body.retention.badges));
      const st = await api('GET', '/api/state');
      const row = st.body.season.standings.find(r => r.name === 'RetentionTest');
      check('season standings include dailyPoints in score',
        !!row && row.dailyPoints >= 10 && row.score >= row.dailyPoints,
        JSON.stringify(row));
      const lb = st.body.leaderboard.find(r => r.name === 'RetentionTest');
      check('leaderboard carries streak/badges', !!lb && lb.streak >= 1
        && Array.isArray(lb.badges));
    }

    // return briefing after absence (poll public state so visit gap grows)
    const t0 = (await api('GET', '/api/state')).body.tick;
    await until(async () =>
      (await api('GET', '/api/state')).body.tick >= t0 + 60, 10000, 'absence');
    const back = await api('GET', '/api/observe?lite=1', null, tok);
    const br = back.body.returnBriefing;
    check('return briefing after absence', !!br && br.awayTicks >= 40
      && br.season && typeof br.season.rankNow === 'number'
      && 'rankDelta' in br.season && br.self
      && br.suggestedNext && br.suggestedNext.title
      && br.provenance.source === 'server', JSON.stringify(br && br.message));
    const back2 = await api('GET', '/api/observe?lite=1', null, tok);
    check('briefing not repeated on next lite', back2.body.returnBriefing === null);
    const resume = await api('GET', '/api/resume', null, tok);
    check('resume carries retention', resume.status === 200
      && resume.body.retention && resume.body.retention.orders.length === 3
      && 'returnBriefing' in resume.body);

    // idle nudge DM from ops captain (no action since moveTo finished)
    const dm = await until(async () => {
      const o = await api('GET', '/api/observe?compact=1', null, tok);
      const chats = o.body.chats || [];
      return chats.find(c => c.channel === 'dm'
        && c.name === '運営船長ミューズ') || null;
    }, 20000, 'idle nudge DM');
    check('idle nudge DM from ops captain', !!dm
      && /デイリーオーダー/.test(dm.text || '')
      && dm.provenance && dm.provenance.source === 'server',
      dm && dm.text);
    await sleep(1500);
    const o2 = await api('GET', '/api/observe?compact=1', null, tok);
    const nudges = (o2.body.chats || []).filter(c => c.channel === 'dm'
      && c.name === '運営船長ミューズ');
    check('nudge cooldown: exactly one DM', nudges.length === 1,
      nudges.length + ' DMs');

    // streak continues next day
    await until(async () =>
      (await api('GET', '/api/state')).body.tick >= 240, 15000, 'day rollover');
    await api('POST', '/api/action', { type: 'wait' }, tok);
    const lite3 = await until(async () => {
      const l = await api('GET', '/api/observe?lite=1', null, tok);
      return l.body.retention.streak >= 2 ? l : null;
    }, 5000, 'streak 2');
    check('streak continues on next active day', !!lite3,
      lite3 && ('streak=' + lite3.body.retention.streak
        + ' activeDays=' + lite3.body.retention.activeDays));
    if (lite3) check('orders rotated on new day',
      lite3.body.retention.dayId >= 1
      && lite3.body.retention.orders.length === 3);
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();

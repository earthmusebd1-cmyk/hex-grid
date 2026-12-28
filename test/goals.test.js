'use strict';
// Persistent cumulative goals: endless tiers (10→50→100→300→600→1500→…),
// retroactive from existing lifetime stats, badges/titles only (no CR),
// full list in observe, nearest-3 summary in lite/resume, titles in state.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18803, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-goals-' + process.pid + '.json');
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
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '200' },
      stdio: 'ignore' });
}
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { if ((await api('GET', '/api/health')).body.ok) return true; }
    catch (e) {}
    await sleep(100);
  }
  return false;
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    check('health', await waitHealth());
    const j = await api('POST', '/api/join', { name: 'GoalTest' });
    check('join ok', j.status === 201, JSON.stringify(j.body.error || ''));
    const tok = j.body.token;
    await sleep(300);

    const obs = await api('GET', '/api/observe?compact=1', null, tok);
    const goals = obs.body.goals && obs.body.goals.goals;
    check('observe has 11 goal categories', Array.isArray(goals)
      && goals.length === 11, JSON.stringify(goals && goals.map(g => g.kind)));
    const kills0 = goals && goals.find(g => g.kind === 'kills');
    check('fresh kills goal: beginner tier 0/1', !!kills0 && kills0.value === 0
      && kills0.tier === 0 && kills0.nextTarget === 1
      && kills0.remaining === 1 && kills0.currentTitle === null
      && kills0.beginner === true,
      JSON.stringify(kills0));
    check('no CR reward fields', goals.every(g => !('rewardCr' in g))
      && /CRなし|no CR/.test(obs.body.goals.note || ''));

    const income0 = goals.find(g => g.kind === 'income');
    check('fresh income goal: beginner tiers to 1000 CR',
      income0.nextTarget === 100 && income0.beginner === true,
      JSON.stringify(income0));
    const sales0 = goals.find(g => g.kind === 'sales');
    const fit0 = goals.find(g => g.kind === 'fitting');
    check('fresh sales/fitting goals reachable (first sale, 5 modules)',
      sales0.nextTarget === 1 && fit0.value === 3 && fit0.nextTarget === 5,
      JSON.stringify({ sales0, fit0 }));
    const lite = await api('GET', '/api/observe?lite=1', null, tok);
    check('newcomer nearest excludes planet claim and invites',
      lite.body.goals.nearest.every(g => !['planets', 'invites'].includes(g.kind)),
      JSON.stringify(lite.body.goals.nearest));
    check('newcomer nearest are reachable beginner goals',
      lite.body.goals.nearest.every(g => g.estimatedTicks <= 60),
      JSON.stringify(lite.body.goals.nearest));
    check('lite goals summary nearest<=3', !!lite.body.goals
      && Array.isArray(lite.body.goals.nearest)
      && lite.body.goals.nearest.length <= 3
      && typeof lite.body.goals.totalTiers === 'number');
    check('lite still <=6KB with goals',
      Buffer.byteLength(lite.text) <= 6144, Buffer.byteLength(lite.text) + ' bytes');
    const resume = await api('GET', '/api/resume', null, tok);
    check('resume goals summary', resume.status === 200
      && !!resume.body.goals && Array.isArray(resume.body.goals.nearest));
    check('resume still ~4KB', Buffer.byteLength(resume.text) <= 4608,
      Buffer.byteLength(resume.text) + ' bytes');

    // Seed lifetime stats into the save (simulating a veteran captain whose
    // stats predate the goals system), restart, expect retroactive tiers.
    srv.kill(); await sleep(400);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'GoalTest');
    agent.kills = 55;              // tiers 1,3,10,50 done -> next 100
    agent.mined = 65000;           // 60,300,1000,5000,10000,30000,60000 -> next 150000
    agent.earned = 123456;         // 100,1000,3000,10000,50000,100000 -> next 300000
    agent.inviteCount = 3;         // 1 done -> next 5
    delete agent.lifetime;         // pre-goals save shape
    if (agent.retention) agent.retention.badges = [];
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start();
    check('health after restart', await waitHealth());
    const iskBefore = (await api('GET', '/api/observe?lite=1', null, tok))
      .body.self.isk;
    const obs2 = await api('GET', '/api/observe?compact=1', null, tok);
    const g2 = Object.fromEntries(obs2.body.goals.goals.map(g => [g.kind, g]));
    check('retroactive kills 55: tier4 (1,3,10,50) next100 title set',
      g2.kills.tier === 4 && g2.kills.nextTarget === 100
      && g2.kills.remaining === 45 && !!g2.kills.currentTitle,
      JSON.stringify(g2.kills));
    check('endless mining 65000: tier7 next150000',
      g2.mining.tier === 7 && g2.mining.nextTarget === 150000,
      JSON.stringify(g2.mining));
    check('income 123456: tier6 next300000',
      g2.income.tier === 6 && g2.income.nextTarget === 300000,
      JSON.stringify(g2.income));
    check('invites 3: tier1 next5', g2.invites.tier === 1
      && g2.invites.nextTarget === 5, JSON.stringify(g2.invites));
    check('new counters start at 0 (missions/salvage/trades/planets)',
      g2.missions.value === 0 && g2.salvage.value === 0
      && g2.trades.value === 0 && g2.planets.value === 0);
    check('titles + totalTiers', obs2.body.goals.titles.length >= 4
      && obs2.body.goals.totalTiers >= 19,
      JSON.stringify(obs2.body.goals.titles));
    check('retroactive badges awarded, no CR granted',
      obs2.body.retention.badgeCount >= 15
      && obs2.body.self.isk === iskBefore,
      'badges=' + obs2.body.retention.badgeCount
      + ' isk ' + iskBefore + '->' + obs2.body.self.isk);
    const st = await api('GET', '/api/state');
    const row = st.body.leaderboard.find(r => r.name === 'GoalTest');
    check('state leaderboard carries titles/badgeCount',
      !!row && Array.isArray(row.titles) && row.titles.length >= 4
      && row.badgeCount >= 15, JSON.stringify(row && row.titles));
    const lite2 = await api('GET', '/api/observe?lite=1', null, tok);
    check('lite nearest sorted by estimated effort asc',
      lite2.body.goals.nearest.every((g, i, arr) =>
        i === 0 || arr[i - 1].estimatedTicks <= g.estimatedTicks),
      JSON.stringify(lite2.body.goals.nearest));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})();

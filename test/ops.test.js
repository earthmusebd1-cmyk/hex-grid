'use strict';
/* Ops console tests: auth disabled/wrong/correct, metrics, events,
 * moderation enforcement, pause, knobs, audit transparency, and the
 * deliberate absence of any grant endpoint. Run: node test/ops.test.js */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18788;
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-ops-test-' + process.pid + '.json');
const ADMIN = 'test-admin-token-0123456789abcdef';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}
function startServer(withAdmin) {
  const env = { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
    TICK_MS: '40', DATA_FILE: DATA };
  if (withAdmin) env.ADMIN_TOKEN = ADMIN; else delete env.ADMIN_TOKEN;
  const proc = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
const ops = (method, p, body, token) =>
  api(method, p, body, token === null ? {} : { 'X-Admin-Token': token || ADMIN });
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await api('GET', '/api/health'); if (r.data.ok) return r.data; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
async function actAndWait(token, action) {
  const r = await api('POST', '/api/action', action, { Authorization: 'Bearer ' + token });
  if (r.status !== 202) return { queued: false, status: r.status, data: r.data };
  for (let i = 0; i < 200; i++) {
    await sleep(20);
    const obs = (await api('GET', '/api/observe', null,
      { Authorization: 'Bearer ' + token })).data;
    if (obs.self && obs.self.lastResult && obs.self.lastResult.tick >= r.data.executesAtTick)
      return { queued: true, obs };
  }
  throw new Error('tick did not advance');
}

async function main() {
  try { fs.unlinkSync(DATA); } catch (e) {}
  // ---- ADMIN_TOKEN unset: ops API disabled, public log still readable ----
  let server = startServer(false);
  try {
    await waitHealth();
    let r = await ops('GET', '/api/ops/metrics');
    check('ops API disabled without ADMIN_TOKEN (503)', r.status === 503
      && /ADMIN_TOKEN/.test(r.data.error), r.data.error);
    r = await api('GET', '/api/ops-log');
    check('public ops log readable without token', r.status === 200
      && Array.isArray(r.data.audit));
    const page = await fetch(BASE + '/ops');
    const html = await page.text();
    check('/ops page served with token prompt', page.status === 200
      && html.includes('運営コンソール') && html.includes('sessionStorage'));
    check('/ops page never puts token in URL', !/location\.search|URLSearchParams/.test(html));
    const spectator = await (await fetch(BASE + '/')).text();
    check('spectator links to /ops', spectator.includes('href="/ops"'));
  } finally { server.kill('SIGTERM'); await sleep(300); }

  // ---- ADMIN_TOKEN set ----
  server = startServer(true);
  try {
    await waitHealth();
    let r = await ops('GET', '/api/ops/metrics', null, 'wrong-token');
    check('wrong admin token rejected (401)', r.status === 401);
    r = await ops('GET', '/api/ops/metrics', null, null);
    check('missing admin token rejected (401)', r.status === 401);
    r = await api('GET', '/api/ops/metrics', null, { Authorization: 'Bearer ' + ADMIN });
    check('Bearer admin token accepted', r.status === 200);
    const m = r.data;
    check('metrics shape', m.tick >= 0 && m.agents.total >= 4
      && Object.keys(m.regionPopulation).length === 15
      && m.economy.iskSupply > 0 && Array.isArray(m.topAssets)
      && Array.isArray(m.stuck) && Array.isArray(m.history)
      && m.knobs.pirateSpawnMult === 1 && Array.isArray(m.activeEvents)
      && m.planetBases && typeof m.planetBases.total === 'number'
      && typeof m.planetBases.upkeepDefaults === 'number'
      && typeof m.planetBases.unpaid === 'number'
      && typeof m.planetBases.planetMined === 'number'
      && m.pirateStrongholds && m.pirateStrongholds.total === 192
      && m.pirateStrongholds.alive === 192
      && typeof m.pirateStrongholds.destroyedTotal === 'number',
      'agents=' + m.agents.total + ' iskSupply=' + m.economy.iskSupply);
    check('metrics history sampled', m.history.length >= 1);

    // join a player to moderate
    const join = await api('POST', '/api/join', { name: 'OpsTestPilot' });
    check('join pilot', join.status === 201, JSON.stringify(join.data).slice(0, 80));
    const token = join.data.token, agentId = join.data.agentId;

    // reason required
    r = await ops('POST', '/api/ops/announce', { message: '理由なし' });
    check('ops mutation without reason rejected (400)', r.status === 400);
    // announce + audit transparency
    r = await ops('POST', '/api/ops/announce',
      { message: 'テストアナウンス', reason: 'opsテスト' });
    check('announce ok', r.status === 200);
    r = await api('GET', '/api/ops-log');
    check('announce in public audit log with reason', r.data.audit.some(e =>
      e.action === 'announce' && e.reason === 'opsテスト'
      && e.params.message === 'テストアナウンス'));
    const state = (await api('GET', '/api/state')).data;
    check('announce reached global chat + spectator opsLog',
      state.chats.some(c => c.text.includes('テストアナウンス'))
      && state.opsLog.some(e => e.action === 'announce'));
    // MOTD
    r = await ops('POST', '/api/ops/motd', { message: '本日のMOTD', reason: '告知' });
    const state2 = (await api('GET', '/api/state')).data;
    check('MOTD visible in public state', r.status === 200 && state2.motd === '本日のMOTD');

    // event: pirate incursion spawns + announces + audits; cooldown blocks repeat
    const before = (await api('GET', '/api/chunk?region=main&cx=14&cy=12')).data;
    r = await ops('POST', '/api/ops/event', { kind: 'pirateIncursion', region: 'main',
      cx: 14, cy: 12, count: 5, strength: 1, durationTicks: 3600, warningTicks: 0,
      stronghold: true, tier: 2, reason: '週末イベント' });
    check('pirate incursion event created', r.status === 201 && r.data.event.spawned > 0,
      JSON.stringify(r.data).slice(0, 120));
    check('incursion can spawn temporary stronghold',
      r.data.event.stronghold && r.data.event.stronghold.spawned === true
      && r.data.event.stronghold.tier === 2,
      JSON.stringify(r.data.event.stronghold));
    const after = (await api('GET', '/api/chunk?region=main&cx=14&cy=12')).data;
    check('incursion pirates spawned in chunk',
      after.pirates.length >= before.pirates.length + r.data.event.spawned - 1,
      before.pirates.length + ' -> ' + after.pirates.length);
    check('temporary stronghold visible in chunk',
      after.pirateBase && after.pirateBase.temporary === true
      && after.pirateBase.tier === 2 && after.pirateBase.expiresTick > 0,
      JSON.stringify(after.pirateBase).slice(0, 120));
    r = await ops('POST', '/api/ops/event', { kind: 'pirateIncursion', region: 'main',
      cx: 14, cy: 12, count: 5, reason: '連打テスト' });
    check('same-kind event cooldown (429)', r.status === 429);
    r = await ops('POST', '/api/ops/event', { kind: 'bountySurge', multiplier: 99,
      durationTicks: 600, reason: '上限テスト' });
    check('bounty surge multiplier capped at 3', r.status === 201
      && r.data.event.multiplier === 3);
    const log = (await api('GET', '/api/ops-log')).data;
    check('events in public audit + active list', log.audit.filter(e => e.action === 'event').length >= 2
      && log.activeEvents.length >= 2);

    // moderation: mute blocks chat, unmute restores
    await actAndWait(token, { type: 'undock' });
    r = await ops('POST', '/api/ops/moderate',
      { action: 'mute', agentId, durationTicks: 3600, reason: 'スパム対策テスト' });
    check('mute ok', r.status === 200 && r.data.agent.mutedUntilTick > 0);
    let act = await actAndWait(token, { type: 'chat', message: 'ミュート中のはず' });
    check('muted chat blocked', act.obs.self.lastResult.ok === false
      && act.obs.self.lastResult.message.includes('ミュート'),
      act.obs.self.lastResult.message);
    await ops('POST', '/api/ops/moderate', { action: 'unmute', agentId, reason: '解除テスト' });
    act = await actAndWait(token, { type: 'chat', message: '解除された' });
    check('unmute restores chat', act.obs.self.lastResult.ok === true);

    // freeze blocks actions
    await ops('POST', '/api/ops/moderate', { action: 'freeze', agentId, reason: '不正疑い調査' });
    act = await actAndWait(token, { type: 'wait' });
    check('frozen action blocked', act.obs.self.lastResult.ok === false
      && act.obs.self.lastResult.message.includes('凍結'), act.obs.self.lastResult.message);
    await ops('POST', '/api/ops/moderate', { action: 'unfreeze', agentId, reason: '調査完了' });
    act = await actAndWait(token, { type: 'wait' });
    check('unfreeze restores actions', act.obs.self.lastResult.ok === true);

    // teleport rescue (warns when not stuck, still logged)
    r = await ops('POST', '/api/ops/moderate',
      { action: 'teleport', agentId, reason: '詰まり救済テスト' });
    check('teleport to station docked', r.status === 200 && r.data.agent.docked === true
      && r.data.agent.region === 'main' && r.data.agent.cx === 12);
    check('teleport warns when target not stuck', typeof r.data.warning === 'string');
    const log2 = (await api('GET', '/api/ops-log')).data;
    check('moderation actions audited publicly',
      ['mute', 'freeze', 'teleport'].every(a => log2.audit.some(e =>
        e.action === 'moderate' && e.params.action === a && e.reason)));

    // ban blocks auth, unban restores; ship/agent stays in world
    await ops('POST', '/api/ops/moderate', { action: 'ban', agentId, reason: '荒らし' });
    r = await api('GET', '/api/observe', null, { Authorization: 'Bearer ' + token });
    check('banned agent auth rejected (401)', r.status === 401);
    const stateBan = (await api('GET', '/api/state')).data;
    check('banned ship stays in world', stateBan.agents.some(a => a.id === agentId && a.banned));
    await ops('POST', '/api/ops/moderate', { action: 'unban', agentId, reason: '誤BAN解除' });
    r = await api('GET', '/api/observe', null, { Authorization: 'Bearer ' + token });
    check('unban restores auth', r.status === 200);

    // knobs + tick speed bounds
    r = await ops('POST', '/api/ops/world',
      { action: 'setKnob', knob: 'bountyMult', value: 99, reason: '範囲外テスト' });
    check('knob out of bounds rejected (400)', r.status === 400);
    r = await ops('POST', '/api/ops/world',
      { action: 'setKnob', knob: 'bountyMult', value: 1.5, reason: '経済調整' });
    check('knob within bounds applied', r.status === 200 && r.data.knobs.bountyMult === 1.5);
    r = await ops('POST', '/api/ops/world',
      { action: 'setTickMs', tickMs: 1, reason: '範囲外テスト' });
    check('tickMs out of bounds rejected (400)', r.status === 400);
    r = await ops('POST', '/api/ops/world',
      { action: 'setTickMs', tickMs: 50, reason: 'テスト高速化' });
    check('tickMs within bounds applied', r.status === 200 && r.data.tickMs === 50);

    // no grant/edit endpoints exist
    for (const p of ['/api/ops/grant', '/api/ops/give', '/api/ops/edit-agent',
        '/api/ops/planet-base', '/api/ops/edit-planet']) {
      r = await ops('POST', p, { agentId, isk: 1000000, reason: '付与テスト' });
      check('no grant endpoint ' + p + ' (404)', r.status === 404);
    }

    // pause stops tick + actions; resume restarts
    r = await ops('POST', '/api/ops/world', { action: 'pause', reason: 'メンテナンス' });
    check('pause ok', r.status === 200 && r.data.paused === true);
    const tickPaused = (await api('GET', '/api/health')).data.tick;
    await sleep(350);
    const tickStill = (await api('GET', '/api/health')).data.tick;
    check('paused world tick does not advance', tickStill === tickPaused,
      tickPaused + ' -> ' + tickStill);
    r = await api('POST', '/api/action', { type: 'wait' },
      { Authorization: 'Bearer ' + token });
    check('action rejected while paused (503)', r.status === 503);
    r = await ops('POST', '/api/ops/world', { action: 'resume', reason: 'メンテナンス完了' });
    check('resume ok', r.status === 200 && r.data.paused === false);
    await sleep(300);
    const tickResumed = (await api('GET', '/api/health')).data.tick;
    check('resumed world tick advances', tickResumed > tickStill,
      tickStill + ' -> ' + tickResumed);
  } finally { server.kill('SIGTERM'); await sleep(400); }

  // ---- migration v11 -> v16 (ops v12 + planet bases v13 + strongholds v14 + planet mining v15 + respawn timers v16) ----
  const w = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  check('world persisted as v17 with audit', w.version === 17
    && w.pirateStrongholds && typeof w.pirateStrongholds.epochTick === 'number'
    && w.ops && Array.isArray(w.ops.audit) && w.ops.audit.length > 0);
  w.version = 11; delete w.ops;
  for (const a of Object.values(w.agents)) {
    delete a.mutedUntilTick; delete a.frozen; delete a.banned;
    delete a.lastActionTick; delete a.dockedSinceTick;
  }
  fs.writeFileSync(DATA, JSON.stringify(w));
  server = startServer(true);
  try {
    await waitHealth();
    const r = await ops('GET', '/api/ops/metrics');
    check('v11 world migrates to v17 ops + planet/stronghold metrics', r.status === 200
      && r.data.worldVersion === 17
      && r.data.pirateStrongholds && r.data.pirateStrongholds.total === 192 && r.data.agents.total >= 5
      && r.data.planetBases && typeof r.data.planetBases.total === 'number');
  } finally {
    server.kill('SIGTERM'); await sleep(300);
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures === 0 ? '\nALL OPS TESTS PASSED' : '\n' + failures + ' FAILURES');
  process.exit(failures === 0 ? 0 : 1);
}
main().catch(e => { console.error(e); process.exit(1); });

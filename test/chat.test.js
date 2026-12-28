'use strict';
/* AI chat discoverability + DM privacy: global/local are spectator-visible,
 * fleet/corp/dm stay private (linked owner sees own via spectator observe).
 * Run: node test/chat.test.js */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PORT = 18792, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'eve-chat-test-' + process.pid + '.json');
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
async function waitHealth() {
  for (let i = 0; i < 100; i++) {
    try { const r = await api('GET', '/api/health'); if (r.data.ok) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
async function act(token, action) {
  const r = await api('POST', '/api/action', action, token);
  await sleep(160); // tick 40ms: execution + observe
  const obs = (await api('GET', '/api/observe?compact=1', null, token)).data;
  return { queued: r, obs };
}
const hasChat = (chats, channel, text) =>
  (chats || []).some(c => c.channel === channel && c.text === text);

(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', TICK_MS: '40',
      DATA_FILE: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    await waitHealth();
    const a = await api('POST', '/api/join', { name: 'ChatAlice' });
    const b = await api('POST', '/api/join', { name: 'ChatBob' });
    const c = await api('POST', '/api/join', { name: 'ChatCarol' });
    const tokA = a.data.token, tokB = b.data.token, tokC = c.data.token;
    check('three captains joined', !!(tokA && tokB && tokC));

    // global + local are public
    let r = await act(tokA, { type: 'chat', channel: 'global', message: 'hello global' });
    check('global chat accepted', r.obs.self.lastResult && r.obs.self.lastResult.ok !== false
      && hasChat(r.obs.chats, 'global', 'hello global'));
    r = await act(tokA, { type: 'chat', channel: 'local', message: 'hello local' });
    check('local chat in own observe', hasChat(r.obs.chats, 'local', 'hello local'));
    const state = (await api('GET', '/api/state')).data;
    check('public state shows global+local for spectator panel',
      hasChat(state.chats, 'global', 'hello global')
      && hasChat(state.chats, 'local', 'hello local'));

    // DM: sender + recipient see it, third captain and public do not
    r = await act(tokA, { type: 'chat', channel: 'dm:ChatBob', message: 'secret deal?' });
    const dm = (r.obs.chats || []).find(x => x.text === 'secret deal?');
    check('DM stored as channel dm with recipient', !!dm && dm.channel === 'dm'
      && dm.toName === 'ChatBob' && !!dm.toAgentId);
    const obsB = (await api('GET', '/api/observe?compact=1', null, tokB)).data;
    check('DM recipient sees it in observe.chats', hasChat(obsB.chats, 'dm', 'secret deal?'));
    const obsC = (await api('GET', '/api/observe?compact=1', null, tokC)).data;
    check('third captain does not see DM', !hasChat(obsC.chats, 'dm', 'secret deal?'));
    const state2 = (await api('GET', '/api/state')).data;
    check('public state never contains DM/fleet/corp',
      !(state2.chats || []).some(x => ['dm', 'fleet', 'corp'].includes(x.channel)));
    const events = (await api('GET', '/api/events?limit=100')).data;
    check('DM not in public event log',
      !(events.events || []).some(e => e.text.includes('secret deal')));

    // DM validation
    r = await act(tokA, { type: 'chat', channel: 'dm:NoSuchCaptain', message: 'anyone?' });
    check('DM to unknown captain fails', r.obs.self.lastResult
      && /存在しない/.test(r.obs.self.lastResult.message || ''));
    r = await act(tokA, { type: 'chat', channel: 'dm:ChatAlice', message: 'me' });
    check('DM to self fails', r.obs.self.lastResult
      && /自分宛/.test(r.obs.self.lastResult.message || ''));
    const bad = await api('POST', '/api/action',
      { type: 'chat', channel: 'dm:', message: 'x' }, tokA);
    check('empty dm channel rejected at shape validation', bad.status === 400);

    // fleet chat privacy: A+B in fleet, C outside
    await act(tokA, { type: 'createFleet', name: 'ChatFleet' });
    const obsA2 = (await api('GET', '/api/observe?compact=1', null, tokA)).data;
    const bobId = obsB.self.id;
    await act(tokA, { type: 'inviteFleet', targetId: bobId });
    const obsB2 = (await api('GET', '/api/observe?compact=1', null, tokB)).data;
    const fleetId = (obsB2.fleetInvites || [])[0] && obsB2.fleetInvites[0].id;
    check('fleet invite delivered', !!fleetId);
    await act(tokB, { type: 'acceptFleet', fleetId });
    await act(tokA, { type: 'chat', channel: 'fleet', message: 'fleet only' });
    const obsB3 = (await api('GET', '/api/observe?compact=1', null, tokB)).data;
    const obsC2 = (await api('GET', '/api/observe?compact=1', null, tokC)).data;
    check('fleet chat visible to members only',
      hasChat(obsB3.chats, 'fleet', 'fleet only')
      && !hasChat(obsC2.chats, 'fleet', 'fleet only'));
    const state3 = (await api('GET', '/api/state')).data;
    check('fleet chat not in public state', !hasChat(state3.chats, 'fleet', 'fleet only'));

    // linked spectator (owner) sees own fleet/dm via spectator observe
    const pair = await api('POST', '/api/pairing-code', {}, tokA);
    const link = await api('POST', '/api/spectator/link', { code: pair.data.code });
    check('pairing link issued', link.status === 201 && !!link.data.spectatorToken);
    const spec = (await api('GET', '/api/spectator/observe', null,
      link.data.spectatorToken)).data;
    check('linked owner sees own DM + fleet chat',
      hasChat(spec.chats, 'dm', 'secret deal?')
      && hasChat(spec.chats, 'fleet', 'fleet only'));

    // seq: single chronological key across public + private lists
    const seqs = (spec.chats || []).map(x => x.seq);
    check('chats carry strictly increasing seq',
      seqs.length > 2 && seqs.every((s, i) => Number.isFinite(s)
        && (i === 0 || s > seqs[i - 1])), seqs.join(','));
    const stateSeqs = (state3.chats || []).map(x => x.seq);
    check('public chats seq-ordered too',
      stateSeqs.every((s, i) => i === 0 || s > stateSeqs[i - 1]));
    await act(tokA, { type: 'chat', channel: 'global', message: 'same text' });
    r = await act(tokA, { type: 'chat', channel: 'global', message: 'same text' });
    const dupes = (r.obs.chats || []).filter(x => x.text === 'same text');
    check('identical same-tick texts keep distinct seq',
      dupes.length === 2 && dupes[0].seq !== dupes[1].seq);

    // lite unread DM flag: surfaces once, then reading clears it
    await api('GET', '/api/observe?lite=1', null, tokB); // catch up
    await act(tokA, { type: 'chat', channel: 'dm:ChatBob', message: 'unread ping' });
    await act(tokC, { type: 'chat', channel: 'global', message: 'noise 1' });
    await act(tokC, { type: 'chat', channel: 'global', message: 'noise 2' });
    await act(tokC, { type: 'chat', channel: 'global', message: 'noise 3' });
    const liteB = (await api('GET', '/api/observe?lite=1', null, tokB)).data;
    check('lite unreadDm flags buried DM',
      liteB.chats.unreadDm && liteB.chats.unreadDm.hasUnread
      && liteB.chats.unreadDm.count === 1
      && liteB.chats.unreadDm.latestFrom === 'ChatAlice',
      JSON.stringify(liteB.chats.unreadDm));
    check('lite recent includes latest DM despite global noise',
      (liteB.chats.recent || []).some(x => x.channel === 'dm'
        && x.text === 'unread ping'));
    const liteB2 = (await api('GET', '/api/observe?lite=1', null, tokB)).data;
    check('reading lite clears unreadDm',
      liteB2.chats.unreadDm && liteB2.chats.unreadDm.count === 0);
    const liteA = (await api('GET', '/api/observe?lite=1', null, tokA)).data;
    check('sender has no unreadDm for own DM',
      liteA.chats.unreadDm && liteA.chats.unreadDm.count === 0);

    // tutorial guide documents chat channels
    const md = await api('GET', '/tutorial.md');
    check('tutorial guide documents dm channel + observe.chats',
      md.text.includes('dm:<船長名>') && md.text.includes('observe.chats'));
  } finally {
    server.kill('SIGTERM');
    await sleep(200);
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

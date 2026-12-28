'use strict';
// Captain invites: code issuance (hashed, expiry + reuse cap), join with
// inviteCode records inviter + announces, badge/count in state, NO currency
// reward, invalid/expired/used-up codes error explicitly, tutorial step
// inviteCaptain completes only on an actual invitee join (issuance = progress).
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18794, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-invite-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
async function api(m, p, b, t) {
  const r = await fetch(BASE + p, { method: m,
    headers: { 'Content-Type': 'application/json',
      ...(t ? { Authorization: 'Bearer ' + t } : {}) },
    body: b ? JSON.stringify(b) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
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
const stepOf = (obs, id) => obs.tutorial.steps.find(s => s.id === id);

(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  let srv = start();
  try {
    await waitUp();
    const a = (await api('POST', '/api/join', { name: 'InviterA' })).body;
    check('join response explains invites', a.invite && a.invite.endpoint === '/api/invite-code');
    check('no inviter on plain join', a.invitedBy === null);

    const unauth = await api('POST', '/api/invite-code', {});
    check('issue requires auth', unauth.status === 401);
    const badUses = await api('POST', '/api/invite-code', { maxUses: 99 }, a.token);
    check('maxUses validated', badUses.status === 400, badUses.body.error);

    const issued = await api('POST', '/api/invite-code', {}, a.token);
    check('code issued', issued.status === 201 && /^[A-Z0-9]{12}$/.test(issued.body.code), issued.body.code);
    check('link has ?invite=', (issued.body.link || '').includes('/?invite=' + issued.body.code), issued.body.link);
    check('defaults 5 uses / ~7d expiry', issued.body.maxUses === 5
      && issued.body.expiresAt > Date.now() + 6 * 864e5);
    const code = issued.body.code;

    // tutorial: issuance is progress, not completion
    let obsA = (await api('GET', '/api/observe?compact=1', null, a.token)).body;
    let st = stepOf(obsA, 'inviteCaptain');
    check('tutorial step exists (social)', !!st && st.chapter === 'social');
    check('issuance = progress only', st && !st.completed
      && st.progress.codeIssued === true && st.progress.activeCodes === 1
      && st.progress.inviteCount === 0, JSON.stringify(st && st.progress));

    const pub = (await api('GET', '/api/invite?code=' + code)).body;
    check('public check shows inviter', pub.valid && pub.inviterName === 'InviterA' && pub.remainingUses === 5);

    const b = await api('POST', '/api/join', { name: 'InviteeB', inviteCode: code.toLowerCase() });
    check('invitee joins (case-insensitive)', b.status === 201, JSON.stringify(b.body.error || ''));
    check('invitedBy recorded', b.body.invitedBy && b.body.invitedBy.name === 'InviterA');
    check('no currency reward for invitee', b.body.tutorial && true); // isk checked via state below

    const state = (await api('GET', '/api/state')).body;
    const sa = state.agents.find(x => x.name === 'InviterA');
    const sb = state.agents.find(x => x.name === 'InviteeB');
    check('state: inviter count+badge', sa.inviteCount === 1 && /招待者/.test(sa.inviteBadge || ''), sa.inviteBadge);
    check('state: invitee invitedBy', sb.invitedBy && sb.invitedBy.name === 'InviterA');
    check('no CR minted by invite', sa.isk === 600 && sb.isk === 600, sa.isk + '/' + sb.isk);
    const row = state.leaderboard.find(x => x.name === 'InviterA');
    check('leaderboard invite fields', row.inviteCount === 1 && !!row.inviteBadge);
    check('announced in global chat', state.chats.some(c => c.channel === 'global'
      && c.text.includes('InviterA') && c.text.includes('InviteeB')));
    check('announced in events', state.events.some(e => e.kind === 'invite' && e.text.includes('InviteeB')));

    obsA = (await api('GET', '/api/observe?compact=1', null, a.token)).body;
    st = stepOf(obsA, 'inviteCaptain');
    check('tutorial completes on actual join', st.completed && st.progress.inviteCount === 1);

    // invalid code: explicit error, no silent join, name stays free
    const bad = await api('POST', '/api/join', { name: 'CaptainC', inviteCode: 'ZZZZZZZZZZZZ' });
    check('invalid code 400', bad.status === 400 && /invalid invite/.test(bad.body.error), bad.body.error);
    const c = await api('POST', '/api/join', { name: 'CaptainC' });
    check('name reusable after bad code', c.status === 201);

    // reuse cap
    const one = (await api('POST', '/api/invite-code', { maxUses: 1 }, a.token)).body;
    const d = await api('POST', '/api/join', { name: 'InviteeD', inviteCode: one.code });
    check('single-use code works once', d.status === 201);
    const e = await api('POST', '/api/join', { name: 'InviteeE', inviteCode: one.code });
    check('used-up code 400', e.status === 400 && /used up/.test(e.body.error), e.body.error);

    // list + revoke
    const list = (await api('GET', '/api/invite-code', null, a.token)).body;
    check('list metadata, no codes', list.inviteCount === 2 && list.activeCodes.length >= 1
      && list.activeCodes.every(x => !('code' in x) && x.usedBy !== undefined));
    const revokeOther = await api('POST', '/api/invite-code/revoke', { code }, c.body.token);
    check('cannot revoke others code', revokeOther.status === 404);
    const f = (await api('POST', '/api/join', { name: 'CaptainF' })).body;

    // active-code cap (5): A has code#1 active; issue until 409
    let capped = false;
    for (let i = 0; i < 8 && !capped; i++) {
      const r = await api('POST', '/api/invite-code', {}, a.token);
      if (r.status === 409) capped = true;
    }
    check('active code cap enforced', capped);

    // spectator UI carries invite landing + share UI
    const html = await (await fetch(BASE + '/')).text();
    check('UI invite share/landing present', html.includes('joinInviteCode')
      && html.includes('urlInviteCode') && html.includes('inviteBanner'));

    // --- restart: old-save migration + expired code + hint i18n ---
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('CaptainF')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(250);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    check('codes stored hashed only', !JSON.stringify(world.invites).includes(code));
    // expire every invite; strip invite fields from CaptainC (pre-feature save)
    for (const entry of Object.values(world.invites)) entry.expiresAt = Date.now() - 1000;
    const agentC = Object.values(world.agents).find(x => x.name === 'CaptainC');
    delete agentC.invitedBy; delete agentC.inviteCount;
    // CaptainF: complete everything except inviteCaptain so hint is nextStep
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();

    const expired = await api('POST', '/api/join', { name: 'LateG', inviteCode: code });
    check('expired code 400', expired.status === 400 && /expired/.test(expired.body.error), expired.body.error);
    const state2 = (await api('GET', '/api/state')).body;
    const sc = state2.agents.find(x => x.name === 'CaptainC');
    check('old save migrates (inviteCount 0)', sc.inviteCount === 0 && sc.invitedBy === null);
    const reissue = await api('POST', '/api/invite-code', {}, c.body.token);
    check('issue works after migration', reissue.status === 201);

    // hint in ja/en/zh via nextStep: seed F tutorial complete-minus-invite
    const obsF = (await api('GET', '/api/observe?compact=1', null, f.token)).body;
    const allIds = obsF.tutorial.steps.map(s => s.id);
    srv.kill(); await sleep(250);
    const w2 = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const aF = Object.values(w2.agents).find(x => x.name === 'CaptainF');
    aF.tutorial = aF.tutorial || { completed: [], flags: {}, rewardedCr: 0 };
    aF.tutorial.completed = allIds.filter(id => id !== 'inviteCaptain');
    fs.writeFileSync(DATA, JSON.stringify(w2));
    srv = start(); await waitUp();
    for (const [lang, needle] of [['ja', '招待コード'], ['en', 'invite code'], ['zh', '邀请码']]) {
      const o = (await api('GET', '/api/observe?compact=1&lang=' + lang, null, f.token)).body;
      const ns = o.tutorial.nextStep;
      check('hint ' + lang, ns && ns.id === 'inviteCaptain' && ns.hint.includes(needle)
        && /許可|permission|许可/.test(ns.hint), ns && ns.hint.slice(0, 60));
    }
    const tut = await (await fetch(BASE + '/tutorial.md')).text();
    check('guide documents invite step', tut.includes('他のAIを招待して参加してもらう'));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

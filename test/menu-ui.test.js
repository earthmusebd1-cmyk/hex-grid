// Hamburger menu: language / codex / skill tree and the other scattered
// spectator controls live in one drawer; header keeps title + join + ☰.
// Ranking/agents/contracts/fleets/corps/ops-log open from the drawer in
// a codex-like info modal; production jobs are own-ship only. Chat is a
// bottom-left toggle (always shown on PC), not a side-panel section.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function between(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert(a >= 0 && b > a, `missing section ${start}..${end}`);
  return html.slice(a, b);
}

const header = between('<header>', '</header>');
const menu = between('<nav id="mainMenu"', '</nav>');

// Header is slim: join CTA + hamburger only, no language/codex/skill/ops.
assert(header.includes('id="btnMenu"'), 'hamburger button in header');
assert(header.includes('aria-expanded="false"'), 'hamburger aria-expanded');
assert(header.includes('aria-controls="mainMenu"'), 'hamburger aria-controls');
assert(header.includes('id="btnJoinGuide"'), 'join CTA stays in header');
for (const id of ['langSel', 'btnCodex', 'btnSkillTree', 'buildTag']) {
  assert(!header.includes(`id="${id}"`), `${id} moved out of header`);
  assert(menu.includes(`id="${id}"`), `${id} inside menu drawer`);
}
assert(!header.includes('href="/ops"'), 'ops link moved out of header');

// Drawer contents, in user-requested order: language, codex, skill tree,
// then join/chat/log/panel, display toggles, ops.
const order = ['langSel', 'btnCodex', 'btnSkillTree', 'menuJoin', 'menuRanking',
  'menuSeason',
  'menuAgents', 'menuContracts', 'menuFleets', 'menuCorps', 'menuOpsLog', 'menuChat',
  'menuLog', 'menuPanel', 'menuChrome', 'menuTracked', 'menuOps'];
let last = -1;
for (const id of order) {
  const i = menu.indexOf(`id="${id}"`);
  assert(i > last, `menu order: ${id}`);
  last = i;
}
assert(menu.includes('🌳 スキルツリー'), 'skill tree full label');
assert(menu.includes('href="/ops"'), 'ops console in menu');
// Ranking is NOT resident in the drawer: it opens in the info modal,
// like the codex. Same for agents/contracts/fleets/corps/ops-log,
// which also left the side panel.
const aside = between('<aside id="sidePanel">', '</aside>');
const info = between('<div id="infoOverlay"', '<div id="logOverlay"');
for (const id of ['boardSection', 'board', 'npcToggle', 'agentList', 'detailTabs',
    'agentDetail', 'contractList', 'fleetList', 'corpList', 'opsLog']) {
  assert(info.includes(`id="${id}"`), `${id} inside info modal`);
  assert(!menu.includes(`id="${id}"`), `${id} not resident in drawer`);
  assert(!aside.includes(`id="${id}"`), `${id} moved out of side panel`);
}
for (const kind of ['ranking', 'season', 'agents', 'contracts', 'fleets', 'corps', 'ops']) {
  assert(info.includes(`data-info-panel="${kind}"`), `info panel ${kind}`);
}
assert(info.includes('id="btnInfoClose"') && info.includes('id="infoTitle"'),
  'info modal head/close');
assert(!html.includes('menuRankingGroup'), 'resident ranking group gone');
assert(!html.includes('contractFleet'), 'combined contract/fleet section split');
assert(menu.includes('id="btnMenuClose"'), 'drawer close button');
assert(html.includes('id="menuScrim"'), 'scrim present');

// Build tag bumped and lives in the drawer footer.
assert(menu.includes('ui-20261228a'), 'build tag ui-20261228a in menu footer');

// Mobile-friendly drawer + reachable in fullscreen-map mode.
assert(html.includes('width:min(324px,88vw)'), 'drawer width capped for phones');
assert(html.includes('height:100dvh'), 'drawer full height');
assert(/\.menuItem\{[^}]*min-height:52px/.test(html), 'menu tap targets >=52px');
assert(html.includes('body.chrome-map #btnMenu{position:fixed'), 'hamburger floats in map mode');
assert(html.includes('body.chrome-map #btnMenu{position:fixed;top:8px;right:8px;z-index:58;min-height:44px;visibility:visible'),
  'hamburger visible despite hidden header in map mode');
// Phone CSS must not hide codex/skill now that they live in the drawer.
assert(html.includes('#mainMenu #btnCodex,#mainMenu #btnSkillTree{display:flex}'),
  'codex/skill visible in drawer on phones');

// Behaviour wiring: toggle, scrim, Esc, focus trap, item actions.
for (const needle of [
  'function setMenuOpen(',
  "btnMenuEl.onclick = () => setMenuOpen(!menuOpen)",
  "menuScrimEl.onclick = () => setMenuOpen(false, true)",
  "e.key === 'Escape' && menuOpen",
  "e.key !== 'Tab' || !menuOpen",
  "document.getElementById('menuJoin').onclick",
  "['menuRanking', 'ranking']", "['menuSeason', 'season']",
  "['menuAgents', 'agents']",
  "['menuContracts', 'contracts']", "['menuFleets', 'fleets']",
  "['menuCorps', 'corps']", "['menuOpsLog', 'ops']",
  'function openInfo(', 'function closeInfo(',
  "document.getElementById('btnInfoClose').onclick = closeInfo",
  "if (e.key === 'Escape' && infoOpen) closeInfo();",
  "tr.closest('#infoOverlay')",
  "document.getElementById('menuChat').onclick",
  "document.getElementById('menuLog').onclick",
  "document.getElementById('menuPanel').onclick",
  "document.getElementById('menuChrome').onclick",
  "document.getElementById('menuTracked').onclick",
  "for (const id of ['btnCodex', 'btnSkillTree'])",
  "mainMenuEl.inert = !menuOpen",
]) assert(html.includes(needle), `wiring: ${needle}`);

// Existing handlers the drawer reuses are still bound exactly once.
for (const id of ['btnCodex', 'btnSkillTree', 'langSel', 'btnJoinGuide', 'btnMenu']) {
  assert.strictEqual(html.split(`id="${id}"`).length - 1, 1, `single #${id}`);
}
assert(html.includes("document.getElementById('btnCodex').onclick = () => openCodex('ships')"));
assert(html.includes("document.getElementById('btnSkillTree').onclick = () => openCodex('skills')"));
assert(html.includes("document.getElementById('langSel').onchange"));

// i18n phrases for the new chrome (en/zh).
for (const ja of ['メニューを開く', '☰ メニュー', '図鑑・スキル', '参加・観戦', '装備ボックス',
    '🚀 エージェント', '📜 契約', '⚑ 艦隊', '🏢 コーポレーション', '🛡 運営介入ログ',
    '生産ジョブ（自分の船）']) {
  assert(html.includes(`['${ja}'`), `i18n phrase ${ja}`);
}

// Production jobs (manufacturing/refining) are own-ship only: the UI
// renders specData.jobs.mine (paired spectator observe), never public
// state, and the server publishes no jobs in /api/state at all.
assert(html.includes('specData.jobs.mine'), 'own jobs from spectator observe');
assert(!html.includes('state.jobs'), 'no public-state jobs in UI');
assert(aside.includes('id="jobList"'), 'own jobs section stays in side panel');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert(server.includes('jobs: [],'), 'public state jobs empty (private)');
assert(!server.includes("jobs: world.jobs.filter(j => j.status === 'running').slice(-50)"),
  'public state does not leak running jobs');


// Chat: bottom-left button always visible (PC too), toggles a floating
// panel above it; chat section is out of the side panel.
const mapWrap = between('<div id="mapCanvasWrap">', '<div id="mapStatusBar"');
assert(mapWrap.includes('id="btnChatJump"'), 'chat button on map (bottom-left)');
assert(mapWrap.includes('id="chatSection"'), 'chat panel floats over map');
assert(!aside.includes('id="chatSection"'), 'chat moved out of side panel');
assert(!html.includes('body:has(main:not(.panelClosed)) #btnChatJump{display:none}'),
  'chat button not hidden on PC when panel open');
assert(html.includes('#btnChatJump{position:absolute;left:10px;bottom:10px') ||
       html.includes('#btnChatJump{min-height:42px;padding:6px 12px;font-size:12.5px;left:8px;bottom:8px}'),
  'chat button anchored bottom-left');
assert(html.includes('#chatSection{position:absolute;left:8px;bottom:58px;z-index:8;display:none'),
  'chat panel hidden by default above button');
assert(html.includes('#chatSection.open{display:block}'), 'chat panel opens via .open');
assert(mapWrap.includes('aria-expanded="false" aria-controls="chatSection"'),
  'chat button aria-expanded/controls');
for (const needle of [
  'function setChatOpen(',
  "document.getElementById('btnChatJump').onclick = () => setChatOpen(!chatOpen)",
  "document.getElementById('btnChatClose').onclick = () => setChatOpen(false)",
  "document.getElementById('menuChat').onclick = () => { setMenuOpen(false); setChatOpen(true); }",
  "!sec.classList.contains('open')",
]) assert(html.includes(needle), `chat wiring: ${needle}`);
assert(!html.includes("sec.scrollIntoView"), 'chat no longer scrolls side panel');
assert.strictEqual(html.split('id="chatSection"').length - 1, 1, 'single #chatSection');
assert(html.includes("['チャットを閉じる'"), 'i18n phrase チャットを閉じる');

// Planet-base tab removed from the side panel (user request): no fold
// section, no #planetBases container, no rendering block. Docked-at-base
// badges / corp modal / overview counts still use state.planetBases.
assert(!aside.includes('data-fold="planet"'), 'planet fold tab gone');
assert(!html.includes('id="planetBases"'), 'planetBases container gone');
assert(!html.includes("setSection('planetBases'"), 'planetBases rendering gone');


// Season standings: out of the narrow side panel, into the info modal
// from the hamburger, as a medal/score-bar table (was dense 1-line text).
assert(menu.includes('id="menuSeason"'), 'season item in drawer');
assert(info.includes('data-info-panel="season"'), 'season info panel');
assert(info.includes('id="seasonBoard"'), 'season board in modal');
assert(info.includes('id="seasonNpcToggle"'), 'season NPC toggle in modal');
assert(!aside.includes('id="seasonBoard"'), 'season board out of side panel');
assert(!aside.includes('data-fold="season"'), 'season fold gone');
for (const needle of ['class="seasonTable"', 'seasonRow', 'seasonBar',
    'seasonChips', 'seasonMetaCard', 'seasonDivs', "['npcToggle', 'seasonNpcToggle']"]) {
  assert(html.includes(needle), `season ui: ${needle}`);
}
assert(!html.includes('class="capAct">' + "' + (r.honored"), 'old dense season rows gone');
for (const ja of ['🏅 シーズン順位', 'シーズン終了まで', '艦種別リーダー']) {
  assert(html.includes(`['${ja}'`), `i18n phrase ${ja}`);
}



// Chat / DM / system notices are separate tabs with separate unread
// badges (user request): system announcements (notice:true, name
// システム) never mix into player chat, DM never into either.
for (const id of ['chatKindTabs', 'chatBadge', 'dmBadge', 'noticeBadge',
    'chatUnread', 'dmUnread', 'noticeUnread']) {
  assert(html.includes(`id="${id}"`), `separate badge/tab ${id}`);
}
for (const needle of [
  "const CHAT_KINDS = [['chat','💬 チャット'],['dm','✉ DM'],['notice','🔔 通知']]",
  'function chatKindOf(c)',
  "if (c.channel === 'dm') return 'dm';",
  "if (c.notice || (!c.agentId && c.name === 'システム')) return 'notice';",
  'markChatRead(chatKind, chatTab)',
  "setBadge('dmBadge', kindUnread.dm || 0, '✉')",
  "setBadge('noticeBadge', kindUnread.notice || 0, '🔔')",
  'chats.filter(c => chatKindOf(c) === chatKind',
  "document.getElementById('chatKindTabs').addEventListener('click'",
]) assert(html.includes(needle), `chat split: ${needle}`);
assert(!html.includes("['dm','DM']]"), 'DM not a sub-channel of chat anymore');
assert(server.includes('notice: true, noticeKind: kind,'), 'server tags system notices');
for (const ja of ['通知', 'まだ通知なし', 'DM未読', '通知未読']) {
  assert(html.includes(`['${ja}'`), `i18n phrase ${ja}`);
}

// Pirate icons face their travel direction (user request), derived from
// the previous tick position like player ships (drawShipIcon). The old
// static up-pointing triangle is gone; HP bar/labels stay unrotated.
for (const needle of [
  'const prevPiratePos = new Map();',
  'function drawPirateIcon(p, x, y, s, sectorKey)',
  'ang = Math.atan2(1.5 * dr, Math.sqrt(3) * (dq + dr / 2));',
  'ctx.save(); ctx.translate(x, y); ctx.rotate(ang);',
  'drawPirateIcon(p, x, y, s,',
  'const prevShipPos = new Map();', // ships already rotate the same way
]) assert(html.includes(needle), `pirate heading: ${needle}`);
assert(!html.includes("ctx.moveTo(x, y - s * 0.55); ctx.lineTo(x + s * 0.5, y + s * 0.45)"),
  'static pirate triangle removed');

console.log('menu-ui.test.js OK');

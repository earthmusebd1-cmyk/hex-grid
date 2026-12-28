'use strict';
/*
 * Operations CLI for the Muse 運営エージェント.
 * Usage (ADMIN_TOKEN must match the server's env; never put it in a URL):
 *   ADMIN_TOKEN=... node examples/ops.js metrics
 *   ADMIN_TOKEN=... node examples/ops.js agents
 *   ADMIN_TOKEN=... node examples/ops.js announce "週末イベント開始" --reason "定期告知"
 *   ADMIN_TOKEN=... node examples/ops.js motd "本日21時 海賊大襲来" --reason "イベント告知"
 *   ADMIN_TOKEN=... node examples/ops.js event pirateIncursion --region main --cx 14 --cy 12 --count 8 --strength 1.2 --duration 3600 --reason "週末イベント"
 *   ADMIN_TOKEN=... node examples/ops.js event bountySurge --multiplier 2 --duration 7200 --reason "経済活性化"
 *   ADMIN_TOKEN=... node examples/ops.js moderate mute <agentId> --duration 3600 --reason "スパム"
 *   ADMIN_TOKEN=... node examples/ops.js moderate teleport <agentId> --reason "詰まり救済"
 *   ADMIN_TOKEN=... node examples/ops.js world pause --reason "メンテナンス"
 *   ADMIN_TOKEN=... node examples/ops.js world knob bountyMult 1.5 --reason "経済調整"
 *   node examples/ops.js log          (public audit log, no token needed)
 * Server URL: EVE_SERVER env (default http://127.0.0.1:8787).
 * There is intentionally no grant/edit command: ops cannot give CR,
 * items or ships, nor edit HP/assets. See OPS.md.
 */
const BASE = (process.env.EVE_SERVER || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN = process.env.ADMIN_TOKEN || '';

function parseArgs(argv) {
  const positional = [], opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[++i];
    else positional.push(argv[i]);
  }
  return { positional, opts };
}
async function call(method, path, body, auth = true) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json',
      ...(auth && TOKEN ? { 'X-Admin-Token': TOKEN } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error || ('HTTP ' + res.status)) + ' [' + method + ' ' + path + ']');
  return data;
}
async function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2));
  const [cmd, a1, a2, a3] = positional;
  const reason = opts.reason;
  const needReason = () => {
    if (!reason) throw new Error('--reason is required (public audit log)');
    return reason;
  };
  let out;
  if (cmd === 'metrics') out = await call('GET', '/api/ops/metrics');
  else if (cmd === 'agents') out = await call('GET', '/api/ops/agents');
  else if (cmd === 'log') out = await call('GET', '/api/ops-log', null, false);
  else if (cmd === 'announce')
    out = await call('POST', '/api/ops/announce', { message: a1, reason: needReason() });
  else if (cmd === 'motd')
    out = await call('POST', '/api/ops/motd', { message: a1 || '', reason: needReason() });
  else if (cmd === 'event') out = await call('POST', '/api/ops/event', {
    kind: a1, region: opts.region, cx: opts.cx ? Number(opts.cx) : undefined,
    cy: opts.cy ? Number(opts.cy) : undefined,
    count: opts.count ? Number(opts.count) : undefined,
    strength: opts.strength ? Number(opts.strength) : undefined,
    multiplier: opts.multiplier ? Number(opts.multiplier) : undefined,
    durationTicks: opts.duration ? Number(opts.duration) : undefined,
    warningTicks: opts.warning ? Number(opts.warning) : undefined,
    reason: needReason() });
  else if (cmd === 'event-cancel') out = await call('POST', '/api/ops/event/cancel',
    { eventId: a1, kind: opts.kind, reason: needReason() });
  else if (cmd === 'moderate') out = await call('POST', '/api/ops/moderate', {
    action: a1, agentId: a2,
    durationTicks: opts.duration ? Number(opts.duration) : undefined,
    warningTicks: opts.warning ? Number(opts.warning) : undefined,
    reason: needReason() });
  else if (cmd === 'world' && a1 === 'knob') out = await call('POST', '/api/ops/world', {
    action: 'setKnob', knob: a2, value: Number(a3), reason: needReason() });
  else if (cmd === 'world' && a1 === 'tickms') out = await call('POST', '/api/ops/world', {
    action: 'setTickMs', tickMs: Number(a2), reason: needReason() });
  else if (cmd === 'world') out = await call('POST', '/api/ops/world', {
    action: a1, reason: needReason() });
  else {
    console.error('usage: metrics | agents | log | announce <msg> | motd <msg> | '
      + 'event <kind> [--warning N] | event-cancel <eventId> | moderate <action> <agentId> | world pause|resume|knob|tickms'
      + '  (mutations need --reason "...")');
    process.exit(2);
  }
  console.log(JSON.stringify(out, null, 2));
}
main().catch(e => { console.error(e.message); process.exit(1); });

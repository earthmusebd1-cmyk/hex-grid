'use strict';
// Idempotency (clientActionId + receipt ledger), structured error codes,
// and observe diff (?sinceTick=) + ETag.
const { spawn } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18796, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-idem-' + process.pid + '.json');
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
  return { status: r.status, body, headers: r.headers, text };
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
    const j = (await api('POST', '/api/join', { name: 'IdemTest' })).body;
    const tok = j.token;
    for (let i = 0; i < 50; i++) {
      if (fs.existsSync(DATA) && fs.readFileSync(DATA, 'utf8').includes('IdemTest')) break;
      await sleep(100);
    }
    srv.kill(); await sleep(200);
    const world = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    const agent = Object.values(world.agents).find(a => a.name === 'IdemTest');
    agent.docked = true; agent.dockedAt = 'station'; agent.isk = 5000;
    agent.cargo = { veldspar: 10 };
    fs.writeFileSync(DATA, JSON.stringify(world));
    srv = start(); await waitUp();
    const act = a => api('POST', '/api/action', a, tok);
    const obs = () => api('GET', '/api/observe?compact=1', null, tok);

    // --- structured error on shape rejection ---
    let r = await act({ type: 'sell', itemTyp: 'veldspar', clientActionId: 'typo-1' });
    check('unknown field 400', r.status === 400, r.body.error);
    check('structured code unknown_field', r.body.code === 'unknown_field', JSON.stringify(r.body));
    check('field + fix present', r.body.field === 'itemTyp' && /itemType/.test(r.body.fix || ''), r.body.fix);
    check('retryable/retryAfterTicks present',
      r.body.retryable === false && r.body.retryAfterTicks === null);
    // retry of the rejected id returns the same rejection, no execution
    r = await act({ type: 'sell', itemTyp: 'veldspar', clientActionId: 'typo-1' });
    check('rejected retry is duplicate', r.status === 400 && r.body.duplicate === true
      && r.body.code === 'unknown_field', JSON.stringify(r.body));
    // same id, different payload -> conflict
    r = await act({ type: 'wait', clientActionId: 'typo-1' });
    check('id reuse with different payload 409 idempotency_conflict',
      r.status === 409 && r.body.code === 'idempotency_conflict', JSON.stringify(r.body));
    // invalid id format
    r = await act({ type: 'wait', clientActionId: 'bad id!' });
    check('invalid clientActionId 400 structured',
      r.status === 400 && r.body.code === 'invalid_client_action_id'
      && r.body.field === 'clientActionId', JSON.stringify(r.body));

    // --- idempotent sell: execute once despite retries ---
    const sell = { type: 'sell', itemType: 'veldspar', qty: 4, clientActionId: 'sell-1' };
    r = await act(sell);
    check('sell queued 202 with receipt', r.status === 202 && r.body.clientActionId === 'sell-1'
      && r.body.receipt && r.body.receipt.status === 'queued', JSON.stringify(r.body));
    r = await act(sell); // immediate retry while queued / just executed
    check('immediate retry duplicate, not re-queued', r.body.duplicate === true,
      JSON.stringify(r.body));
    await sleep(300);
    let o = (await obs()).body;
    check('sold exactly 4 (cargo 10->6)', o.self.cargoDetail.veldspar === 6,
      JSON.stringify(o.self.cargoDetail));
    check('lastResult carries clientActionId', o.self.lastResult.clientActionId === 'sell-1',
      JSON.stringify(o.self.lastResult));
    const iskAfter = o.self.isk;
    r = await act(sell); // late retry after execution
    check('late retry 200 duplicate with original result',
      r.status === 200 && r.body.duplicate === true && r.body.result
      && r.body.result.ok === true, JSON.stringify(r.body));
    await sleep(200);
    o = (await obs()).body;
    check('no double sell on late retry', o.self.cargoDetail.veldspar === 6
      && o.self.isk === iskAfter, o.self.isk + ' vs ' + iskAfter);

    // key order in JSON must not matter for payload identity
    r = await act({ clientActionId: 'sell-1', qty: 4, itemType: 'veldspar', type: 'sell' });
    check('reordered keys still duplicate (not conflict)',
      r.status === 200 && r.body.duplicate === true, JSON.stringify(r.body));

    // --- receipt ledger ---
    r = await api('GET', '/api/actions', null, tok);
    const ids = (r.body.actions || []).map(a => a.clientActionId + ':' + a.status);
    check('ledger lists receipts', ids.includes('sell-1:done') && ids.includes('typo-1:rejected'),
      ids.join(','));
    check('ledger hides payloadHash', !(r.body.actions || []).some(a => a.payloadHash));
    const sinceTick = r.body.actions.find(a => a.clientActionId === 'sell-1').executedTick;
    r = await api('GET', '/api/actions?since=' + sinceTick, null, tok);
    check('ledger since filter', r.body.actions.every(a => (a.executedTick ?? a.queuedTick) >= sinceTick)
      && r.body.actions.some(a => a.clientActionId === 'sell-1'));
    r = await api('GET', '/api/actions');
    check('ledger requires auth structured 401', r.status === 401 && r.body.code === 'unauthorized');

    // --- structured failure in lastResult (execution-time rejection) ---
    r = await act({ type: 'move', direction: 0, clientActionId: 'move-docked' });
    check('move queued', r.status === 202);
    await sleep(300);
    o = (await obs()).body;
    check('docked move fails with code docked',
      o.self.lastResult.ok === false && o.self.lastResult.code === 'docked'
      && /undock/.test(o.self.lastResult.fix || ''), JSON.stringify(o.self.lastResult));
    check('lastResult.error structured', o.self.lastResult.error
      && o.self.lastResult.error.code === 'docked'
      && 'retryable' in o.self.lastResult.error);

    // already-queued conflict is structured + retryable (id not burned)
    const [q1, q2] = await Promise.all([
      act({ type: 'wait', clientActionId: 'wait-a' }),
      act({ type: 'wait', clientActionId: 'wait-b' })]);
    const conflict = [q1, q2].find(x => x.status === 409);
    if (conflict) check('already queued 409 structured retryable',
      conflict.body.code === 'action_already_queued' && conflict.body.retryable === true
      && conflict.body.retryAfterTicks === 1, JSON.stringify(conflict.body));
    else check('already queued 409 structured retryable (skipped: tick boundary)', true);
    await sleep(300);

    // --- observe ETag + diff ---
    let full = await api('GET', '/api/observe?compact=1', null, tok);
    const etag = full.headers.get('etag');
    check('observe has ETag', !!etag, etag);
    check('full observe has self+chunk', !!(full.body.self && full.body.chunk));
    let r304 = await api('GET', '/api/observe?compact=1', null, tok,
      { 'If-None-Match': etag });
    // tick may have advanced; 304 only if identical payload. Either is fine,
    // but a 304 must have an empty body and a 200 a fresh ETag.
    check('If-None-Match honored or fresh ETag',
      (r304.status === 304 && r304.text === '')
      || (r304.status === 200 && r304.headers.get('etag')), String(r304.status));
    // diff from the tick we just saw
    const baseTick = full.body.tick;
    await sleep(160); // let ticks advance
    let diff = await api('GET', '/api/observe?compact=1&sinceTick=' + baseTick, null, tok);
    if (diff.body.diff === true) {
      check('diff lists changed sections', Array.isArray(diff.body.changed)
        && diff.body.changed.includes('tick'), JSON.stringify(diff.body.changed));
      check('diff omits unchanged sections',
        diff.body.changed.every(k => k in diff.body)
        && Object.keys(diff.body).every(k =>
          ['tick', 'tickMs', 'diff', 'sinceTick', 'changed'].includes(k)
          || diff.body.changed.includes(k)));
      check('diff smaller than full', diff.text.length < full.text.length,
        diff.text.length + ' < ' + full.text.length);
    } else {
      // cache was overwritten by the 304 probe; must fall back to full, marked
      check('diff fallback is full + diff:false', diff.body.diff === false
        && !!(diff.body.self && diff.body.chunk), JSON.stringify(diff.body.diff));
    }
    // stale sinceTick -> full, never wrong data
    let stale = await api('GET', '/api/observe?compact=1&sinceTick=1', null, tok);
    check('stale sinceTick returns full observe', stale.body.diff === false
      && !!(stale.body.self && stale.body.chunk));
    // clean diff path: observe, wait, diff from that exact tick
    full = await api('GET', '/api/observe?compact=1', null, tok);
    await sleep(160);
    diff = await api('GET', '/api/observe?compact=1&sinceTick=' + full.body.tick, null, tok);
    check('clean diff:true', diff.body.diff === true && diff.body.sinceTick === full.body.tick,
      JSON.stringify({ diff: diff.body.diff, sinceTick: diff.body.sinceTick, base: full.body.tick }));
    check('diff tick advanced', diff.body.tick > full.body.tick);

    // ledger survives restart (persisted on agent)
    srv.kill(); await sleep(300);
    srv = start(); await waitUp();
    r = await act(sell);
    check('duplicate still recognized after restart',
      r.status === 200 && r.body.duplicate === true, JSON.stringify(r.body));
    o = (await obs()).body;
    check('cargo still 6 after restart retry', o.self.cargoDetail.veldspar === 6,
      JSON.stringify(o.self.cargoDetail));
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

'use strict';
// Response framing: explicit Content-Length (never chunked) + br/gzip/deflate
// compression. Chunked large JSON was truncated / 502 through the Funnel proxy.
const { spawn } = require('child_process');
const http = require('http'); const zlib = require('zlib');
const fs = require('fs'); const os = require('os'); const path = require('path');
const PORT = 18798, BASE = 'http://127.0.0.1:' + PORT;
const DATA = path.join(os.tmpdir(), 'hg-http-' + process.pid + '.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fail = 0;
const check = (n, c, x) => { console.log((c ? 'PASS ' : 'FAIL ') + n + (x ? ' — ' + x : '')); if (!c) fail++; };
function raw(method, p, headers, agent) {
  return new Promise((resolve, reject) => {
    const req = http.request(BASE + p, { method, headers: headers || {}, agent }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers,
        body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try { if ((await raw('GET', '/api/health')).status === 200) return; } catch (e) {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
(async () => {
  try { fs.unlinkSync(DATA); } catch (e) {}
  const srv = spawn('node', [path.join(__dirname, '..', 'server.js')],
    { env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      TICK_MS: '40', DATA_FILE: DATA, SAVE_INTERVAL_MS: '250' }, stdio: 'ignore' });
  try {
    await waitUp();
    // join to get a token for observe
    const join = await new Promise((resolve, reject) => {
      const data = JSON.stringify({ name: 'HttpTest' });
      const req = http.request(BASE + '/api/join', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
        const c = []; res.on('data', x => c.push(x));
        res.on('end', () => resolve(JSON.parse(Buffer.concat(c).toString())));
      });
      req.on('error', reject); req.end(data);
    });
    const tok = join.token;
    check('join token issued', !!tok);

    // uncompressed: Content-Length present, no chunked, length matches body
    let r = await raw('GET', '/api/state');
    check('state uncompressed has Content-Length, not chunked',
      Number(r.headers['content-length']) === r.body.length
      && !r.headers['transfer-encoding'] && !r.headers['content-encoding'],
      JSON.stringify(r.headers));
    check('state body is valid JSON', !!JSON.parse(r.body.toString()).tick !== false);
    const plainLen = r.body.length;

    // gzip
    r = await raw('GET', '/api/state', { 'Accept-Encoding': 'gzip' });
    check('state gzip encoded + length matches',
      r.headers['content-encoding'] === 'gzip'
      && Number(r.headers['content-length']) === r.body.length
      && r.body.length < plainLen, r.body.length + ' < ' + plainLen);
    check('gzip body decompresses to JSON',
      Number.isFinite(JSON.parse(zlib.gunzipSync(r.body).toString()).tick));
    check('Vary includes Accept-Encoding',
      String(r.headers.vary || '').includes('Accept-Encoding'));

    // br preferred when offered, q=0 respected
    r = await raw('GET', '/api/state', { 'Accept-Encoding': 'gzip, deflate, br' });
    check('br preferred', r.headers['content-encoding'] === 'br'
      && Number.isFinite(JSON.parse(zlib.brotliDecompressSync(r.body).toString()).tick));
    r = await raw('GET', '/api/state', { 'Accept-Encoding': 'br;q=0, gzip;q=0' });
    check('q=0 disables compression', !r.headers['content-encoding']
      && Number(r.headers['content-length']) === r.body.length);

    // observe (the reported 502 path) compressed + ETag 304 still works
    const auth = { Authorization: 'Bearer ' + tok, 'Accept-Encoding': 'gzip' };
    r = await raw('GET', '/api/observe?lite=1', auth);
    check('observe lite gzip + length',
      r.status === 200 && Number(r.headers['content-length']) === r.body.length
      && Number.isFinite(JSON.parse(zlib.gunzipSync(r.body).toString()).tick),
      'status ' + r.status);
    const etag = r.headers.etag;
    r = await raw('GET', '/api/observe?lite=1', { ...auth, 'If-None-Match': etag });
    check('observe ETag 304 empty', r.status === 304 && r.body.length === 0);

    // index.html compressed, much smaller
    r = await raw('GET', '/', { 'Accept-Encoding': 'gzip' });
    check('index gzip + build tag',
      r.headers['content-encoding'] === 'gzip'
      && Number(r.headers['content-length']) === r.body.length
      && zlib.gunzipSync(r.body).toString().includes('ui-20261228a'));

    // OPTIONS 204 has no body (was "{}" on a 204)
    r = await raw('OPTIONS', '/api/state');
    check('OPTIONS 204 empty body', r.status === 204 && r.body.length === 0);

    // keep-alive: two requests on one agent/socket both succeed
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const a = await raw('GET', '/api/state', { 'Accept-Encoding': 'gzip' }, agent);
    const b = await raw('GET', '/api/health', {}, agent);
    check('keep-alive reuse works', a.status === 200 && b.status === 200
      && String(a.headers.connection || '').toLowerCase() !== 'close');
    agent.destroy();
  } finally {
    srv.kill();
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
  console.log(fail ? fail + ' FAILURES' : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });

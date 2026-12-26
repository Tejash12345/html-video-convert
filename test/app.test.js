const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const AdmZip = require('adm-zip');

process.env.RENDER_ACCESS_KEY = 'test-key';
const app = require('../server');
const { loadTemplate } = require('../src/template');
const { isPublicAddress } = require('../src/sandbox-proxy');

let server;
let base;
before(async () => {
  server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

/** Posts a render and splits the response into JSON messages and video bytes. */
async function render(content, fields = {}, { name = 'page.html', key = 'test-key' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([content]), name);
  const settings = { width: 320, height: 180, duration: 0.5, fps: 10, ...fields };
  for (const [field, value] of Object.entries(settings)) form.append(field, String(value));
  const res = await fetch(`${base}/api/generate`, { method: 'POST', body: form, headers: { 'X-Access-Key': key } });
  let rest = Buffer.from(await res.arrayBuffer());
  if (!res.ok) return { status: res.status, error: JSON.parse(rest).error };
  const messages = [];
  while (rest.length) {
    const end = rest.indexOf(10);
    messages.push(JSON.parse(rest.subarray(0, end)));
    rest = rest.subarray(end + 1);
    if (messages.at(-1).type === 'done') break;
  }
  return { status: res.status, last: messages.at(-1), video: rest };
}

test('renders HTML to an MP4 and returns all of it', async () => {
  const { last, video } = await render('<h1>hello</h1>', { width: 321, height: 181 }); // odd sizes are rounded
  assert.strictEqual(last.type, 'done', last.message);
  assert.strictEqual(video.length, last.size);
  assert.strictEqual(video.toString('latin1', 4, 8), 'ftyp');
});

test('a zero-delay interval does not hang the render', async () => {
  const { last } = await render('<script>setInterval(() => {}, 0)</script>');
  assert.strictEqual(last.type, 'done', last.message);
});

test('pages cannot reach local services', async () => {
  const hits = [];
  const internal = http.createServer((req, res) => { hits.push(req.url); res.end('secret'); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => internal.once('listening', resolve));
  const { port } = internal.address();
  const urls = ['127.0.0.1', 'localhost', '[::1]', '2130706433'].map((host) => `http://${host}:${port}/x`);
  const { last } = await render(`${urls.map((u) => `<img src="${u}"><iframe src="${u}"></iframe>`).join('')}
    <script>for (const u of ${JSON.stringify(urls)}) { fetch(u, { mode: 'no-cors' }).catch(() => {}); new WebSocket(u.replace('http', 'ws')); }</script>`);
  internal.close();
  assert.strictEqual(last.type, 'done', last.message);
  assert.deepStrictEqual(hits, []);
});

test('rejects bad input and a wrong access key', async () => {
  assert.strictEqual((await render('x', {}, { key: 'nope' })).status, 401);
  assert.match((await render('x', { duration: 9999 })).error, /duration/);
  assert.match((await render('x', {}, { name: 'a.exe' })).error, /Only/);
  assert.match((await render('x', {}, { name: 'a.zip' })).error, /ZIP/);
});

test('loadTemplate picks the index closest to the root and limits unpacked size', () => {
  const zip = new AdmZip();
  zip.addFile('site/deep/index.html', Buffer.from('b'));
  zip.addFile('site/index.html', Buffer.from('a'));
  zip.addFile('about.html', Buffer.from('c'));
  assert.strictEqual(loadTemplate(zip.toBuffer(), 't.zip').entry, 'site/index.html');

  const bomb = new AdmZip();
  bomb.addFile('index.html', Buffer.alloc(101 * 1024 * 1024));
  assert.throws(() => loadTemplate(bomb.toBuffer(), 't.zip'), /unpacks to more than/);
});

test('isPublicAddress', () => {
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.ok(isPublicAddress(ip), ip);
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.100.0.1', '0.0.0.0',
    '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::', 'x']) {
    assert.ok(!isPublicAddress(ip), ip);
  }
});

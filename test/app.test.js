const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const AdmZip = require('adm-zip');

process.env.RENDER_ACCESS_KEY = 'test-key';
const app = require('../server');
const { loadTemplate } = require('../src/template');
const { isPublicAddress } = require('../src/sandbox-proxy');
const { viewportFor } = require('../src/renderer');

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

test('rejects formats and combinations that cannot be made', async () => {
  assert.match((await render('x', { format: 'avi' })).error, /format/);
  assert.match((await render('x', { format: 'constructor' })).error, /format/);
  assert.match((await render('x', { transparent: true })).error, /WebM/);
  assert.match((await render('x', { format: 'gif', width: 1920, height: 1080 })).error, /GIF/);
});

test('makes a WebM and a GIF where FFmpeg has the encoders', async () => {
  const { formats } = await (await fetch(`${base}/api/health`)).json();
  const signatures = { webm: '1a45dfa3', gif: '47494638' };
  for (const format of formats.filter((name) => name !== 'mp4')) {
    const { last, video } = await render('<h1>hello</h1>', { format });
    assert.strictEqual(last.type, 'done', last.message);
    assert.strictEqual(video.length, last.size);
    assert.strictEqual(video.toString('hex', 0, 4), signatures[format]);
  }
});

test('health tells the page what is available, without secrets', async () => {
  const text = await (await fetch(`${base}/api/health`)).text();
  const health = JSON.parse(text);
  assert.ok(!text.includes('test-key'));
  assert.strictEqual(health.accessKeyRequired, true);
  assert.ok(health.formats.includes('mp4'));
  assert.deepStrictEqual([health.ai, health.sharing], [false, false]);
});

test('the access key can be checked before an upload', async () => {
  const status = async (key) => (await fetch(`${base}/api/access`, { headers: { 'X-Access-Key': key } })).status;
  assert.strictEqual(await status('test-key'), 204);
  assert.strictEqual(await status('nope'), 401);
});

test('the preview uses the same clock and page size as the renderer', async () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
  assert.strictEqual(read('public/js/virtual-time.js'), read('src/virtual-time.js'));

  const { layoutSize } = await import('../public/js/html-tools.js');
  const html = '<meta name="viewport" content="width=device-width">';
  for (const deviceMode of ['desktop', 'mobile']) {
    for (const [width, height] of [[1920, 1080], [1080, 1920]]) {
      const { width: w, height: h } = viewportFor({ width, height, deviceMode, quality: 'fast' });
      assert.deepStrictEqual(layoutSize({ width, height, deviceMode }, html), { width: w, height: h });
    }
  }
});

test('html-tools', async () => {
  const { fold, unfold, findFields, setField, maskPrivate } = await import('../public/js/html-tools.js');
  const font = `<style>@font-face{src:url(data:font/woff2;base64,${'A'.repeat(4000)})}</style>`;
  const { text, data } = fold(font);
  assert.ok(text.length < 200);
  assert.strictEqual(unfold(text, data), font);

  const page = '<h1 data-edit="Headline">Hi</h1><style>:root{--a: #ff0000; /* Accent */}</style>';
  assert.deepStrictEqual(findFields(page).map((f) => f.name), ['Headline', 'Accent']);
  assert.ok(setField(page, { kind: 'text', name: 'Headline' }, '<img src=x>').includes('&lt;img src=x&gt;'));

  const { texts, restore } = maskPrivate('Write to bob@example.com or +44 20 7946 0958');
  assert.ok(!/bob|7946/.test(texts[0]));
  assert.strictEqual(restore(texts[0]), 'Write to bob@example.com or +44 20 7946 0958');
});

const postJson = (route, body) => fetch(base + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
});

test('AI and share links do not exist until the service address is set', async () => {
  assert.strictEqual((await postJson('/api/ai', { prompt: 'x' })).status, 404);
  assert.strictEqual((await postJson('/api/share', { html: 'x' })).status, 404);
  assert.strictEqual((await fetch(`${base}/api/share/abc`)).status, 404);
});

test('AI and share links', async (t) => {
  const page = '<!DOCTYPE html><html><h1>Hello</h1></html>';
  const saved = {};
  const keys = [];
  let reply = null; // [status, body] instead of the normal answer, for everything but 'limit'
  const service = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const send = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (body.op === 'limit') {
      keys.push(body.key);
      return send(200, { allowed: true });
    }
    if (reply) return send(...reply);
    if (body.op === 'save') {
      saved.id1 = body.content;
      return send(200, { id: 'id1' });
    }
    if (body.op === 'load') return saved[body.id] ? send(200, { content: saved[body.id] }) : send(404, {});
    send(200, { text: `Here it is:\n${page}` });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => service.once('listening', resolve));
  process.env.APPS_AI_URL = `http://127.0.0.1:${service.address().port}`;
  t.after(() => {
    delete process.env.APPS_AI_URL;
    service.close();
  });

  const ask = { prompt: 'x', width: 1920, height: 1080, duration: 5 };
  const answer = await postJson('/api/ai', ask);
  assert.match(answer.headers.get('content-type'), /json/);
  assert.strictEqual((await answer.json()).html.trim(), page);
  assert.strictEqual((await postJson('/api/ai', { ...ask, prompt: 'x'.repeat(501) })).status, 400);
  for (const text of ['Sorry.', '<!DOCTYPE html><h1>cut', page.replace('<h1>', '<script src="https://x.test/a.js"></script><h1>')]) {
    reply = [200, { text }];
    assert.strictEqual((await postJson('/api/ai', ask)).status, 502, text);
  }
  reply = [503, {}];
  assert.strictEqual((await postJson('/api/ai', ask)).status, 503);

  for (const [status, error] of [[429, 'Too many links were made today.'], [507, 'The storage is full.']]) {
    reply = [status, { error }];
    const refused = await postJson('/api/share', { html: page });
    assert.deepStrictEqual([refused.status, await refused.json()], [status, { error }]);
  }
  reply = null;
  const { id } = await (await postJson('/api/share', { html: page, settings: { fps: 60, duration: 999, evil: 1 }, name: 'x' })).json();
  const shared = await fetch(`${base}/api/share/${id}`);
  assert.match(shared.headers.get('content-type'), /json/); // never a page of this site
  assert.deepStrictEqual(await shared.json(), { html: page, settings: { fps: 60 } });
  assert.strictEqual((await fetch(`${base}/api/share/unknown`)).status, 404);
  assert.strictEqual((await postJson('/api/share', { html: 'x'.repeat(300001) })).status, 413);

  assert.ok(keys.length && keys.every((key) => /^[\w:.-]{1,120}$/.test(key) && !key.includes('127.0.0.1')));
});

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const express = require('express');
const multer = require('multer');
const { loadTemplate } = require('./src/template');
const { renderVideo } = require('./src/renderer');

const PORT = process.env.PORT || 3000;
const ON_VERCEL = Boolean(process.env.VERCEL);
// Vercel rejects request bodies over 4.5 MB before they reach this app
const MAX_UPLOAD_MB = ON_VERCEL ? 4 : 50;
const RENDER_TIMEOUT_MS = (Number(process.env.RENDER_TIMEOUT_SECONDS) || (ON_VERCEL ? 285 : 1800)) * 1000;
const MAX_WAITING = 2;

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 20, fieldSize: 10 * 1024 }
}).single('file');

function requireAccessKey(req, res, next) {
  const expected = process.env.RENDER_ACCESS_KEY;
  if (!expected) {
    // A public render endpoint can use up the whole Vercel account's quota, so production stays closed until a key is set.
    if (process.env.VERCEL_ENV === 'production') {
      return res.status(503).json({ error: 'Rendering is turned off until RENDER_ACCESS_KEY is set in the Vercel project settings.' });
    }
    return next();
  }
  const hash = (value) => crypto.createHash('sha256').update(value).digest();
  if (crypto.timingSafeEqual(hash(req.get('x-access-key') || ''), hash(expected))) return next();
  res.status(401).json({ error: 'A valid access key is required.' });
}

function parseSettings(body) {
  const number = (name, fallback, min, max) => {
    if (body[name] === undefined || body[name] === '') return fallback;
    const value = Number(body[name]);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${name} must be a number from ${min} to ${max}.`);
    }
    return value;
  };
  const even = (value) => 2 * Math.round(value / 2); // H.264 with yuv420p needs even dimensions
  return {
    width: even(number('width', 1920, 128, 3840)),
    height: even(number('height', 1080, 128, 3840)),
    duration: number('duration', 5, 0.1, 60),
    fps: Math.round(number('fps', 30, 1, 60)),
    deviceMode: body.deviceMode === 'mobile' ? 'mobile' : 'desktop',
    quality: body.renderQuality === 'high' ? 'high' : 'fast',
    hideSelectors: String(body.hideSelectors || '')
  };
}

// One render at a time per instance: a browser plus FFmpeg nearly fills a 2 GB / 1 vCPU function.
let lastRender = Promise.resolve();
let activeRenders = 0;

app.get('/api/health', (req, res) => {
  res.json({ ok: true, maxUploadMb: MAX_UPLOAD_MB, accessKeyRequired: Boolean(process.env.RENDER_ACCESS_KEY) });
});

/**
 * Renders the uploaded HTML/ZIP and answers on the same connection, because another
 * request could reach a different instance that knows nothing about this render.
 *
 * The response is a stream: one JSON object per line, { type: 'progress' | 'error' | 'done' }.
 * After the 'done' line come exactly `size` bytes of MP4 data.
 */
app.post('/api/generate', requireAccessKey, upload, async (req, res) => {
  const deadline = Date.now() + RENDER_TIMEOUT_MS;
  if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
  if (!/\.(html?|zip)$/i.test(req.file.originalname)) {
    return res.status(400).json({ error: 'Only .html and .zip files are supported.' });
  }

  let settings;
  let template;
  try {
    settings = parseSettings(req.body);
    template = loadTemplate(req.file.buffer, req.file.originalname);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (activeRenders > MAX_WAITING) {
    return res.status(503).json({ error: 'The server is busy with other renders. Please try again in a minute.' });
  }

  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no'
  });
  const send = (message) => res.write(JSON.stringify(message) + '\n');
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  activeRenders++;
  if (activeRenders > 1) send({ type: 'progress', percent: 0, message: 'Waiting for another render to finish...' });
  const heartbeat = setInterval(() => send({ type: 'ping' }), 10000);
  const previous = lastRender;
  let release;
  lastRender = new Promise((resolve) => { release = resolve; });

  let workDir;
  try {
    await previous;
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'render-'));
    const outputPath = path.join(workDir, 'video.mp4');
    await renderVideo({
      template,
      settings,
      outputPath,
      deadline,
      signal: abort.signal,
      onProgress: (percent, message) => send({ type: 'progress', percent, message })
    });
    clearInterval(heartbeat);
    const { size } = await fs.promises.stat(outputPath);
    send({ type: 'done', size });
    await pipeline(fs.createReadStream(outputPath), res);
  } catch (err) {
    if (!abort.signal.aborted) {
      console.error('Render failed:', err);
      send({ type: 'error', message: err.message || 'The video could not be created.' });
      res.end();
    }
  } finally {
    clearInterval(heartbeat);
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
    activeRenders--;
    release();
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `The file is too large. The limit is ${MAX_UPLOAD_MB} MB.` });
  }
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`HTML to MP4 is running at http://localhost:${PORT}`));
}

module.exports = app;

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const express = require('express');
const multer = require('multer');
const appsService = require('./src/apps-service');
const { writePage } = require('./src/ai');
const { saveScene, loadScene } = require('./src/share');
const { loadTemplate } = require('./src/template');
const { renderVideo } = require('./src/renderer');
const { FORMATS, GIF_LIMITS, availableFormats } = require('./src/encoder');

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
  const even = (value) => 2 * Math.round(value / 2); // yuv420p needs even dimensions
  const format = body.format || 'mp4';
  if (!Object.hasOwn(FORMATS, format)) throw new Error('format must be mp4, webm or gif.');
  const transparent = body.transparent === 'true';
  if (transparent && format !== 'webm') throw new Error('Only WebM videos can have a transparent background.');
  const settings = {
    width: even(number('width', 1920, 128, 3840)),
    height: even(number('height', 1080, 128, 3840)),
    duration: number('duration', 5, 0.1, 60),
    fps: Math.round(number('fps', 30, 1, 60)),
    deviceMode: body.deviceMode === 'mobile' ? 'mobile' : 'desktop',
    quality: body.renderQuality === 'high' ? 'high' : 'fast',
    hideSelectors: String(body.hideSelectors || ''),
    format,
    transparent
  };
  if (format === 'gif') {
    const { maxEdge, maxFps, maxDuration } = GIF_LIMITS;
    if (Math.max(settings.width, settings.height) > maxEdge || settings.fps > maxFps || settings.duration > maxDuration) {
      throw new Error(`A GIF can be at most ${maxEdge} px on its longest side, ${maxFps} FPS and ${maxDuration} s long.`);
    }
  }
  return settings;
}

// One render at a time per instance: a browser plus FFmpeg nearly fills a 2 GB / 1 vCPU function.
let lastRender = Promise.resolve();
let activeRenders = 0;

app.get('/api/health', async (req, res) => {
  const accessKeyRequired = Boolean(process.env.RENDER_ACCESS_KEY);
  res.json({
    ok: true,
    maxUploadMb: MAX_UPLOAD_MB,
    accessKeyRequired,
    renderingEnabled: accessKeyRequired || process.env.VERCEL_ENV !== 'production',
    timeLimitSeconds: RENDER_TIMEOUT_MS / 1000,
    formats: await availableFormats(),
    gifLimits: GIF_LIMITS,
    ai: appsService.isEnabled(),
    sharing: appsService.isEnabled()
  });
});

// Lets the page check a key before it uploads a project
app.get('/api/access', requireAccessKey, (req, res) => res.status(204).end());

/**
 * Renders the uploaded HTML/ZIP and answers on the same connection, because another
 * request could reach a different instance that knows nothing about this render.
 *
 * The response is a stream: one JSON object per line, { type: 'progress' | 'error' | 'done' }.
 * After the 'done' line come exactly `size` bytes of video data.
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
  if (!(await availableFormats()).includes(settings.format)) {
    return res.status(400).json({ error: `This server cannot create ${settings.format.toUpperCase()} files.` });
  }
  if (res.destroyed) return; // cancelled meanwhile, so 'close' below would never come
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
    // A cancelled request gives its place back at once, also while it is still waiting.
    // Not resolved with the event: that leads to the uploaded file, which would stay in memory until `previous` ends.
    await Promise.race([previous, new Promise((resolve) => abort.signal.addEventListener('abort', () => resolve(), { once: true }))]);
    abort.signal.throwIfAborted();
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'render-'));
    const outputPath = path.join(workDir, `video.${settings.format}`);
    await renderVideo({
      template,
      settings,
      outputPath,
      deadline,
      signal: abort.signal,
      onProgress: (percent, message, details) => send({ type: 'progress', percent, message, ...details })
    });
    clearInterval(heartbeat);
    const { size } = await fs.promises.stat(outputPath);
    send({ type: 'done', size, mimeType: FORMATS[settings.format] });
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
    previous.then(release); // the render before this one may still be running
  }
});

/** Wraps the routes that need the apps service: hidden without it, and every failure is a JSON message. */
const withService = (action) => async (req, res) => {
  if (!appsService.isEnabled()) return res.status(404).json({ error: 'This is not available right now.' });
  try {
    await action(req, res);
  } catch (err) {
    if (!err.status) console.error(err);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Something went wrong on the server.' });
  }
};

// Pages from the AI and from share links are sent as JSON text and never served as a page of this
// site: the browser only runs them in the sandboxed preview, and renders go through the sandbox proxy.
app.post('/api/ai', express.json({ limit: '100kb' }), withService(async (req, res) => {
  res.json({ html: await writePage(req) });
}));
app.post('/api/share', express.json({ limit: '1500kb' }), withService(async (req, res) => {
  res.status(201).json({ id: await saveScene(req) });
}));
app.get('/api/share/:id', withService(async (req, res) => {
  const scene = await loadScene(req);
  res.set({ 'Cache-Control': 'public, max-age=0, s-maxage=3600', 'X-Content-Type-Options': 'nosniff' }).json(scene);
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: `The file is too large. The limit is ${MAX_UPLOAD_MB} MB.` });
  }
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'This page is too large.' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request is not valid JSON.' });
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`HTML to MP4 is running at http://localhost:${PORT}`));
}

module.exports = app;

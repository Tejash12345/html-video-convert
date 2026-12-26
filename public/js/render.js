// Export sizes, the time estimate and the request that renders a video.

export const FORMATS = {
  mp4: { name: 'MP4', sizes: [1080, 720, 480], rates: [24, 30, 60], hint: 'Plays everywhere: phones, slides, video editors and social apps.' },
  webm: { name: 'WebM', sizes: [1080, 720, 480], rates: [24, 30, 60], hint: 'For websites. Can keep a transparent background.' },
  gif: { name: 'GIF', sizes: [540, 360, 240], rates: [10, 20, 25], hint: 'Loops in chats and documents. Large files, so keep it short.' }
};

export const SHAPES = {
  landscape: { name: '16:9', ratio: [16, 9], hint: 'Landscape for YouTube, slides and websites' },
  vertical: { name: '9:16', ratio: [9, 16], hint: 'Vertical for Shorts, Reels and stories' },
  square: { name: '1:1', ratio: [1, 1], hint: 'Square for feed posts' },
  portrait: { name: '4:5', ratio: [4, 5], hint: 'Portrait for feeds on phones' },
  custom: { name: 'Custom', ratio: null, hint: 'Any size from 128 to 3840 px' }
};

const even = (value) => 2 * Math.round(value / 2);

/** Width and height in pixels. `size` is the short side. */
export function dimensions({ shape, size, customWidth, customHeight }) {
  const ratio = SHAPES[shape].ratio;
  if (!ratio) return { width: even(customWidth), height: even(customHeight) };
  const short = Math.min(...ratio);
  return { width: even((size * ratio[0]) / short), height: even((size * ratio[1]) / short) };
}

const START_SECONDS = 4; // browser start and page load

/** Milliseconds per frame, measured on the developer's laptop. Other servers are slower by a constant factor. */
function frameCost({ width, height, quality, format, transparent }) {
  const pixels = (width * height) / 1e6;
  const drawn = pixels * (quality === 'fast' ? 0.49 : 1);
  const encode = { mp4: quality === 'fast' ? 3 : 12, webm: 12, gif: 40 }[format];
  return (30 + 32 * drawn) * (transparent ? 2.3 : 1) + encode * pixels;
}

/**
 * How long a render will take: { low, high, measured }, in seconds.
 * `speed` is how much slower than frameCost() the server was last time, or null before the first render.
 */
export function estimate(settings, speed) {
  const frames = Math.max(1, Math.round(settings.duration * settings.fps));
  const cost = (frames * frameCost(settings)) / 1000;
  if (speed) return { low: START_SECONDS + cost * speed, high: START_SECONDS + cost * speed, measured: true };
  return { low: START_SECONDS + cost, high: START_SECONDS * 2 + cost * 4, measured: false };
}

export const measureSpeed = (settings, millisecondsPerFrame) => millisecondsPerFrame / frameCost(settings);

/** Changes that make a render faster: [{ label, change }]. The last one always brings it under the limit. */
export function waysToFit(settings, speed, limit) {
  const time = (change) => estimate({ ...settings, ...change, ...dimensions({ ...settings, ...change }) }, speed).high;
  const slowestRate = FORMATS[settings.format].rates.find((rate) => rate >= 20);
  const options = [
    settings.quality === 'high' && { label: 'Use Fast quality', change: { quality: 'fast' } },
    settings.fps > 30 && { label: 'Use 30 fps', change: { fps: 30 } },
    settings.shape !== 'custom' && settings.size > 720 && { label: 'Use 720p', change: { size: 720 } },
    settings.fps > slowestRate && settings.fps <= 30 && { label: `Use ${slowestRate} fps`, change: { fps: slowestRate } }
  ].filter(Boolean).slice(0, 2);
  const perSecond = (time({}) - time({ duration: settings.duration / 2 })) / (settings.duration / 2);
  const duration = Math.floor(settings.duration - (time({}) - limit) / perSecond);
  if (duration >= 1 && duration < settings.duration) options.push({ label: `Shorten to ${duration} s`, change: { duration } });
  return options;
}

/** An exact time, for limits. */
export function formatLimit(seconds) {
  const parts = [Math.floor(seconds / 60) && `${Math.floor(seconds / 60)} min`, seconds % 60 && `${Math.round(seconds % 60)} s`];
  return parts.filter(Boolean).join(' ');
}

/** A rounded time, for estimates. */
export function formatTime(seconds) {
  const rounded = seconds < 60 ? Math.max(5, Math.round(seconds / 5) * 5) : Math.round(seconds / 30) * 30;
  if (rounded < 60) return `${rounded} s`;
  const half = rounded % 60 ? '½' : '';
  return `${Math.floor(rounded / 60)}${half} min`;
}

export function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export class NeedsKeyError extends Error {}

/** Errors from the hosting platform are not JSON. */
export async function errorFrom(response) {
  const data = await response.json().catch(() => ({}));
  return new Error(data.error || `The server answered with an error (${response.status}). Try again in a minute.`);
}

/**
 * Sends a project to the server and returns the finished video as a Blob.
 * Progress and the video arrive on the same response: JSON lines first, then the bytes of the file.
 */
export async function renderVideo({ file, fileName, fields, accessKey, signal, onProgress }) {
  const form = new FormData();
  form.append('file', file, fileName);
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const response = await fetch('/api/generate', {
    method: 'POST',
    body: form,
    headers: accessKey ? { 'X-Access-Key': accessKey } : {},
    signal
  });
  if (response.status === 401) throw new NeedsKeyError();
  if (!response.ok) throw await errorFrom(response);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = new Uint8Array(0);
  for (;;) {
    const newline = pending.indexOf(10);
    if (newline === -1) {
      const { done, value } = await reader.read();
      if (done) throw new Error('The connection closed before the video was finished. Try again, or make it shorter.');
      const joined = new Uint8Array(pending.length + value.length);
      joined.set(pending);
      joined.set(value, pending.length);
      pending = joined;
      continue;
    }

    const data = JSON.parse(decoder.decode(pending.subarray(0, newline)));
    pending = pending.slice(newline + 1);
    if (data.type === 'error') throw new Error(data.message);
    if (data.type === 'progress') onProgress(data);
    if (data.type === 'done') {
      onProgress({ percent: 98, message: `Downloading the video (${formatBytes(data.size)})` });
      const chunks = [pending];
      let received = pending.length;
      while (received < data.size) {
        const { done, value } = await reader.read();
        if (done) throw new Error('The connection closed before the video was fully downloaded. Try again.');
        chunks.push(value);
        received += value.length;
      }
      return new Blob(chunks, { type: data.mimeType || 'video/mp4' });
    }
  }
}

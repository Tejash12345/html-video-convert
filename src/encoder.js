const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FORMATS = { mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif' };
const ENCODERS = { mp4: 'libx264', webm: 'libvpx-vp9', gif: 'gif' };
// GIF frames barely compress, so a long or large one is slow to make and too heavy to use.
const GIF_LIMITS = { maxEdge: 960, maxFps: 25, maxDuration: 15 };

let ffmpegPath = null;

function findFfmpeg() {
  if (ffmpegPath) return ffmpegPath;
  ffmpegPath = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((p) => fs.existsSync(p));
  if (!ffmpegPath) {
    ffmpegPath = require('@ffmpeg-installer/ffmpeg').path;
    if (process.platform !== 'win32') {
      try {
        fs.accessSync(ffmpegPath, fs.constants.X_OK);
      } catch {
        // The deployed bundle is read-only, so a lost executable bit can only be fixed on a copy.
        const copy = path.join(os.tmpdir(), 'ffmpeg');
        fs.copyFileSync(ffmpegPath, copy);
        fs.chmodSync(copy, 0o755);
        ffmpegPath = copy;
      }
    }
  }
  return ffmpegPath;
}

let formats = null;

/** The formats this FFmpeg build can write. MP4 is always listed: without it nothing here works. */
function availableFormats() {
  formats ||= new Promise((resolve) => {
    let output = '';
    const child = spawn(findFfmpeg(), ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('error', () => resolve(['mp4']));
    child.on('close', () => {
      const names = output.split('\n').map((line) => line.trim().split(/\s+/)[1]);
      resolve(Object.keys(FORMATS).filter((format) => format === 'mp4' || names.includes(ENCODERS[format])));
    });
  });
  return formats;
}

/** Runs FFmpeg. Returns { child, exited }; `exited` rejects when it fails. */
function runFfmpeg(args, stdin) {
  const child = spawn(findFfmpeg(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: [stdin, 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });

  const exited = new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`FFmpeg could not start: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      if (stderr) console.error('[FFmpeg]', stderr);
      reject(new Error('Video encoding failed.'));
    });
  });
  exited.catch(() => {}); // handled by whoever awaits it
  return { child, exited };
}

/**
 * Starts FFmpeg reading frames from stdin (JPEG, or PNG for a transparent video), so frames never
 * pile up on disk (a 60 s / 60 fps render would not fit in the 500 MB /tmp of a Vercel Function).
 *
 * Returns { writeFrame, finish, kill }.
 */
function startEncoder({ outputPath, fps, width, height, quality, format = 'mp4', transparent = false }) {
  const high = quality === 'high';
  const input = ['-f', 'image2pipe', '-c:v', transparent ? 'png' : 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0'];
  // Without the last two flags every colour comes out a little darker, and white is not quite white
  const resize = `scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int:in_color_matrix=bt601:in_range=pc`;
  // Players assume BT.709 for HD video, while JPEG frames are BT.601 full range.
  const toVideo = ['-vf', `${resize}:out_color_matrix=bt709:out_range=tv`];
  const bt709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'];
  const oneThread = ['-threads', '1']; // keeps memory use low on small instances

  const frames = `${outputPath}.mkv`; // GIF only: a GIF needs its palette before the first frame is written
  const output = {
    mp4: [
      ...toVideo, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...bt709,
      '-crf', high ? '12' : '18',
      '-preset', high ? 'medium' : 'ultrafast',
      ...oneThread, '-movflags', '+faststart', outputPath
    ],
    webm: [
      ...toVideo, '-c:v', 'libvpx-vp9', '-pix_fmt', transparent ? 'yuva420p' : 'yuv420p', ...bt709,
      '-b:v', '0', '-crf', high ? '18' : '30',
      '-deadline', 'realtime', '-cpu-used', high ? '5' : '8',
      ...(transparent ? ['-auto-alt-ref', '0'] : []),
      ...oneThread, outputPath
    ],
    gif: ['-c:v', 'copy', frames]
  }[format];

  let current = runFfmpeg([...input, ...output], 'pipe');
  let killed = false;
  const { stdin } = current.child;
  stdin.on('error', () => {}); // reported through the exit code

  async function makeGif() {
    const palette = `${outputPath}.png`;
    const steps = [
      ['-i', frames, '-vf', `${resize},palettegen=stats_mode=diff`, palette],
      ['-i', frames, '-i', palette, '-lavfi', `${resize}[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
        '-loop', '0', outputPath]
    ];
    for (const args of steps) {
      if (killed) return;
      current = runFfmpeg([...oneThread, ...args], 'ignore');
      await current.exited;
    }
  }

  return {
    async writeFrame(buffer) {
      if (!stdin.write(buffer)) {
        await Promise.race([new Promise((resolve) => stdin.once('drain', resolve)), current.exited]);
      }
    },
    async finish() {
      stdin.end();
      await current.exited;
      if (format === 'gif') await makeGif();
    },
    kill() {
      killed = true;
      current.child.kill('SIGKILL');
      return current.exited.catch(() => {});
    }
  };
}

module.exports = { startEncoder, availableFormats, FORMATS, GIF_LIMITS };

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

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

/**
 * Starts FFmpeg reading JPEG frames from stdin, so frames never pile up on disk
 * (a 60 s / 60 fps render would not fit in the 500 MB /tmp of a Vercel Function).
 *
 * Returns { writeFrame, finish, kill }.
 */
function startEncoder({ outputPath, fps, width, height, quality }) {
  const high = quality === 'high';
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
    // Players assume BT.709 for HD video, while JPEG frames are BT.601 full range.
    '-vf', `scale=${width}:${height}:flags=lanczos:in_color_matrix=bt601:out_color_matrix=bt709:in_range=pc:out_range=tv`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-crf', high ? '12' : '18',
    '-preset', high ? 'medium' : 'ultrafast',
    '-threads', '1', // keeps memory use low on small instances
    '-movflags', '+faststart',
    outputPath
  ];

  const child = spawn(findFfmpeg(), args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  child.stdin.on('error', () => {}); // reported through the exit code

  const exited = new Promise((resolve, reject) => {
    child.on('error', (err) => reject(new Error(`FFmpeg could not start: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      console.error('[FFmpeg]', stderr);
      reject(new Error('Video encoding failed.'));
    });
  });
  exited.catch(() => {}); // handled by whoever awaits it below

  return {
    async writeFrame(buffer) {
      if (!child.stdin.write(buffer)) {
        await Promise.race([new Promise((resolve) => child.stdin.once('drain', resolve)), exited]);
      }
    },
    finish() {
      child.stdin.end();
      return exited;
    },
    kill() {
      child.kill('SIGKILL');
      return exited.catch(() => {});
    }
  };
}

module.exports = { startEncoder };

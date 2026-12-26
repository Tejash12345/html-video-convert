const fs = require('fs');
const { startEncoder } = require('./encoder');
const { startSandboxProxy, TEMPLATE_ORIGIN } = require('./sandbox-proxy');
const installVirtualTime = require('./virtual-time');

const BROWSER_PATHS = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome']
};

// Flags from @sparticuz/chromium that would weaken the page sandbox described in sandbox-proxy.js.
const UNSAFE_FLAGS = ['--disable-web-security', '--allow-running-insecure-content'];

async function findBrowser() {
  const installed = process.env.CHROME_PATH || (BROWSER_PATHS[process.platform] || []).find((p) => fs.existsSync(p));
  if (installed) {
    // Reading every frame back from a GPU is slower than drawing it in software
    const args = ['--disable-gpu', '--enable-unsafe-swiftshader'];
    if (process.platform === 'linux') args.push('--no-sandbox'); // Chrome's sandbox does not start in most containers
    return { executablePath: installed, args };
  }

  if (process.platform === 'linux') {
    const { default: chromium } = await import('@sparticuz/chromium');
    const executablePath = await chromium.executablePath();
    return { executablePath, args: chromium.args.filter((arg) => !UNSAFE_FLAGS.includes(arg)) };
  }
  throw new Error('No Chrome or Chromium found. Install Chrome or set CHROME_PATH.');
}

async function launchBrowser(proxyUrl) {
  const { executablePath, args } = await findBrowser();
  // The browser runs untrusted pages, so it only gets the variables it needs, never secrets.
  const env = {};
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'LOCALAPPDATA', 'USERPROFILE', 'LANG',
    'LD_LIBRARY_PATH', 'FONTCONFIG_PATH']) {
    if (process.env[name]) env[name] = process.env[name];
  }

  // puppeteer-core is an ES module, which Vercel's runtime refuses to load with require().
  const { default: puppeteer } = await import('puppeteer-core');
  return puppeteer.launch({
    executablePath,
    env,
    headless: 'shell',
    protocolTimeout: 60000,
    args: [
      ...args,
      `--proxy-server=${proxyUrl}`,
      '--proxy-bypass-list=<-loopback>', // send localhost through the proxy too
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // no DNS outside the proxy
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--hide-scrollbars',
      '--mute-audio'
    ]
  });
}

function viewportFor({ width, height, deviceMode, quality }) {
  // "fast" draws 0.7x the pixels and lets FFmpeg scale the frames up. The page is laid out at the
  // same size either way, so both qualities (and the preview in public/) show the same picture.
  const scale = quality === 'fast' ? 0.7 : 1;
  if (deviceMode !== 'mobile') return { width, height, deviceScaleFactor: scale };
  const cssWidth = height > width ? 360 : 640;
  return {
    width: cssWidth,
    height: Math.round(cssWidth * (height / width)),
    deviceScaleFactor: (width * scale) / cssWidth,
    isMobile: true,
    hasTouch: true
  };
}

/**
 * Renders a template (see template.js) to a video file, one frame at a time.
 *
 * settings: { width, height, duration, fps, deviceMode, quality, hideSelectors, format, transparent }
 * deadline: Date.now() value after which the render is abandoned
 * signal: AbortSignal that stops the render, e.g. when the client goes away
 */
async function renderVideo({ template, settings, outputPath, deadline, signal, onProgress }) {
  const { width, height, duration, fps, deviceMode, quality, hideSelectors, format, transparent } = settings;
  const tooSlow = (detail) => new Error(
    `This render does not fit in the time limit${detail}. Try a shorter duration, fewer FPS, a smaller resolution or Fast quality.`
  );

  let proxy;
  let browser;
  let encoder;
  let stopReason = null;
  const stop = (reason) => {
    stopReason ||= reason;
    // Ends whatever the render is waiting for
    encoder?.kill();
    browser?.close().catch(() => {});
  };
  const onAbort = () => stop(new Error('Cancelled.'));
  signal.addEventListener('abort', onAbort);
  const timer = setTimeout(() => stop(tooSlow('')), Math.max(0, deadline - Date.now()));
  const check = () => { if (stopReason) throw stopReason; };

  try {
    if (signal.aborted) onAbort();
    check();
    onProgress(2, 'Starting browser...');
    proxy = await startSandboxProxy(template);
    browser = await launchBrowser(proxy.url);
    check();

    const page = await browser.newPage();
    page.on('dialog', (dialog) => dialog.dismiss().catch(() => {})); // alert() would block forever
    if (deviceMode === 'mobile') {
      await page.setUserAgent({
        userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
      });
    }
    await page.setViewport(viewportFor(settings));
    await page.evaluateOnNewDocument(installVirtualTime);

    onProgress(5, 'Loading HTML page...');
    const entryUrl = `${TEMPLATE_ORIGIN}/${template.entry.split('/').map(encodeURIComponent).join('/')}`;
    await page.goto(entryUrl, { waitUntil: 'load', timeout: 30000 }).catch((err) => {
      check();
      if (err.name !== 'TimeoutError') throw err;
      onProgress(6, 'Some resources are still loading after 30 s, continuing without them...');
    });

    let css = '* { -webkit-font-smoothing: antialiased !important; text-rendering: optimizeLegibility !important; }';
    if (hideSelectors.trim()) {
      css += `\n${hideSelectors} { display: none !important; }`;
    }
    await page.addStyleTag({ content: css });

    // Let web fonts and images settle (in real time; the page's own clock stands still)
    await Promise.race([
      page.evaluate(() => document.fonts.ready.then(() => true)),
      new Promise((resolve) => setTimeout(resolve, 5000))
    ]);
    await new Promise((resolve) => setTimeout(resolve, 300));

    if (transparent) {
      const client = await page.createCDPSession();
      await client.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    }
    const shot = transparent
      ? { type: 'png', optimizeForSpeed: true } // JPEG has no transparency
      : { type: 'jpeg', quality: quality === 'high' ? 95 : 80, optimizeForSpeed: true };

    encoder = startEncoder({ outputPath, fps, width, height, quality, format, transparent });
    const totalFrames = Math.max(1, Math.round(duration * fps));
    const startedAt = Date.now();

    for (let frame = 1; frame <= totalFrames; frame++) {
      check();
      await page.evaluate((ms) => window.__advanceTime__(ms), frame === 1 ? 0 : 1000 / fps);
      const image = await page.screenshot(shot);
      await encoder.writeFrame(image);

      const elapsed = Date.now() - startedAt;
      const needed = (elapsed / frame) * totalFrames;
      // Give up early instead of burning CPU quota on a render that cannot finish
      if (elapsed > 15000 && startedAt + needed > deadline + 0.15 * needed) {
        throw tooSlow(` (it needs about ${Math.round(needed / 1000)} s)`);
      }
      onProgress(8 + Math.round((frame / totalFrames) * 88), `Rendered frame ${frame}/${totalFrames}`, {
        frame,
        totalFrames,
        secondsLeft: frame < 5 ? null : Math.ceil((needed - elapsed) / 1000)
      });
    }

    onProgress(97, format === 'gif' ? 'Choosing colours for the GIF...' : 'Finishing video...');
    await encoder.finish();
    encoder = null;
    check();
  } catch (err) {
    if (stopReason) throw stopReason;
    if (err.name === 'ProtocolError' && /timed out/.test(err.message)) {
      throw new Error('The page stopped responding while it was being rendered.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    await encoder?.kill();
    await browser?.close().catch(() => {});
    proxy?.close();
  }
}

module.exports = { renderVideo, viewportFor };

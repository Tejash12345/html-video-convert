/*
 * Runs inside the sandboxed preview before the page's own scripts. preview.js wraps this file and
 * virtual-time.js in one function and passes `module` and `options`, so the preview is moved by the
 * same clock as the renderer: the page stands still until it is told to go to a frame.
 */
const host = window.parent;
const now = performance.now.bind(performance);
const realTimeout = window.setTimeout.bind(window);
const wait = (ms) => new Promise((resolve) => realTimeout(resolve, ms));
const send = (message) => host.postMessage(message, '*');

let reports = 0;
const report = (problem) => { if (++reports <= 20) send({ type: 'problem', ...problem }); };
window.addEventListener('error', (event) => {
  if (event.target === window) return report({ message: event.message.replace(/^Uncaught /, ''), line: event.lineno });
  const url = event.target.getAttribute?.('src') || event.target.getAttribute?.('href');
  if (url) report({ missing: url.slice(0, 200) });
}, true);
window.addEventListener('unhandledrejection', (event) => report({ message: String(event.reason?.message || event.reason) }));
// The virtual clock logs errors from timers and animation frames instead of throwing them
const logError = console.error;
console.error = (...args) => {
  logError.apply(console, args);
  if (args[0] instanceof Error) report({ message: args[0].message });
};

// A sandboxed page may not use storage, but in the renderer it can
for (const name of ['localStorage', 'sessionStorage']) {
  const items = new Map();
  Object.defineProperty(window, name, {
    configurable: true,
    value: {
      getItem: (key) => items.get(String(key)) ?? null,
      setItem: (key, value) => { items.set(String(key), String(value)); },
      removeItem: (key) => { items.delete(String(key)); },
      clear: () => items.clear(),
      key: (index) => [...items.keys()][index] ?? null,
      get length() { return items.size; }
    }
  });
}

module.exports();

let frame = -1;
let target = -1;
let working = false;
const channel = new MessageChannel();
channel.port1.onmessage = work;

function work() {
  // In slices, so a long jump does not block the page
  const pause = now() + 30;
  while (frame < target && now() < pause) {
    window.__advanceTime__(frame < 0 ? 0 : options.frameMs);
    frame++;
  }
  working = frame < target;
  if (working) channel.port2.postMessage(0);
  send({ type: 'frame', frame });
}

window.addEventListener('message', (event) => {
  if (event.source !== host) return;
  event.stopImmediatePropagation();
  target = event.data.seek;
  if (!working) work();
});

const loaded = new Promise((resolve) => window.addEventListener('load', resolve));
Promise.race([loaded, wait(10000)])
  .then(() => Promise.race([document.fonts.ready, wait(5000)]))
  .then(() => {
    const style = document.createElement('style');
    style.textContent = options.css;
    (document.head || document.documentElement).append(style);
    send({ type: 'ready' });
  });

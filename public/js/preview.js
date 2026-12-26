import { layoutSize, withFirstScript } from './html-tools.js';

let frameCode = null;
function loadFrameCode() {
  const text = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} did not load`);
    return response.text();
  };
  frameCode ||= Promise.all([text('/js/virtual-time.js'), text('/js/preview-frame.js')]).catch((err) => {
    frameCode = null;
    throw err;
  });
  return frameCode;
}

/**
 * Shows a page exactly as the renderer will film it, one frame at a time, in a sandboxed iframe.
 *
 * The page's clock can only move forward. To go back, a second copy is loaded behind the visible
 * one, moved to the wanted frame and then swapped in.
 *
 * onFrame(frame), onState({ loading, playing }), onProblem({ message, line } | { missing } | { slow })
 */
export class Preview {
  playing = false;
  frame = 0;
  totalFrames = 1;

  #holder; #on;
  #page = ''; #size = { width: 1920, height: 1080 }; #fps = 30;
  #front = null; // the copy on screen
  #next = null; // the copy being prepared for #wanted
  #spare = null; // a copy waiting at the first frame, so playback can loop
  #wanted = 0;
  #startFrame = 0; #startTime = 0;
  #load = 0; #slowTimer = 0;

  constructor(holder, on) {
    this.#holder = holder;
    this.#on = on;
    window.addEventListener('message', (event) => this.#receive(event));
    new ResizeObserver(() => this.#fit()).observe(holder);
  }

  /** settings: { width, height, deviceMode, fps, duration, css, fromStart } */
  async load(html, settings) {
    const load = ++this.#load;
    const [clock, driver] = await loadFrameCode();
    if (load !== this.#load) return;

    const options = { css: settings.css, frameMs: 1000 / settings.fps };
    const code = `(() => { const module = {}; const options = ${JSON.stringify(options)};\n${clock}\n${driver}\n})()`;
    const time = settings.fromStart ? 0 : this.frame / this.#fps;
    this.#page = withFirstScript(html, code);
    this.#size = layoutSize(settings, html);
    this.#fps = settings.fps;
    this.totalFrames = Math.max(1, Math.round(settings.duration * settings.fps));
    this.#wanted = Math.min(Math.round(time * settings.fps), this.totalFrames - 1);

    this.#next?.element.remove();
    this.#spare?.element.remove();
    this.#next = this.#spare = null;
    this.#prepare();
    if (this.playing) this.#spare = this.#open(0);
  }

  seek(frame) {
    this.#wanted = Math.max(0, Math.min(frame, this.totalFrames - 1));
    if (this.#next) {
      // One that is already past the wanted frame may finish, so something shows while dragging
      if (this.#next.target <= this.#wanted) this.#move(this.#next, this.#wanted);
    } else if (this.#front?.target <= this.#wanted) {
      this.#move(this.#front, this.#wanted);
    } else if (this.#front) {
      this.#prepare();
    }
    this.#restartClock(this.#wanted);
  }

  play() {
    if (this.playing) return;
    this.playing = true;
    if (this.#page) this.#spare ||= this.#open(0);
    this.seek(this.frame >= this.totalFrames - 1 ? 0 : this.frame);
    this.#state();
    requestAnimationFrame(() => this.#tick());
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.#state();
  }

  clear() {
    this.#load++;
    clearTimeout(this.#slowTimer);
    for (const copy of [this.#front, this.#next, this.#spare]) copy?.element.remove();
    this.#front = this.#next = this.#spare = null;
    this.#page = '';
    this.playing = false;
    this.frame = 0;
    this.#state();
  }

  #tick() {
    if (!this.playing) return;
    requestAnimationFrame(() => this.#tick());
    if (this.#next || !this.#front) return;

    const due = this.#startFrame + Math.floor(((performance.now() - this.#startTime) * this.#fps) / 1000);
    if (due >= this.totalFrames) {
      if (this.#spare?.at !== 0) return; // hold the last frame until the next round is ready
      this.#wanted = 0;
      this.#show(this.#spare);
      this.#spare = this.#open(0);
      this.#restartClock(0);
    } else if (this.#front.at === this.#front.target && due > this.#front.at) {
      this.#wanted = due;
      this.#move(this.#front, due);
    }
  }

  #restartClock(frame) {
    this.#startFrame = frame;
    this.#startTime = performance.now();
  }

  #open(target) {
    const element = document.createElement('iframe');
    // Without allow-same-origin the page gets an origin of its own: it cannot reach this
    // site's page, its storage or the access key, whatever its scripts do.
    element.setAttribute('sandbox', 'allow-scripts');
    element.title = 'Preview of your page';
    element.inert = true;
    this.#place(element);
    this.#holder.prepend(element);
    element.getBoundingClientRect(); // laid out first, or the page's scripts can see a window of 0 by 0
    element.srcdoc = this.#page;
    return { element, ready: false, at: -1, target };
  }

  /** Gets a copy at #wanted ready behind the visible one. */
  #prepare() {
    clearTimeout(this.#slowTimer);
    this.#slowTimer = setTimeout(() => this.#on.onProblem({ slow: true }), 8000);
    if (this.#spare) {
      this.#next = this.#spare;
      this.#spare = this.playing ? this.#open(0) : null;
      this.#move(this.#next, this.#wanted);
      if (this.#next.at === this.#wanted) return this.#show(this.#next);
    } else {
      this.#next = this.#open(this.#wanted);
    }
    this.#state();
  }

  #move(copy, target) {
    copy.target = target;
    if (copy.ready && copy.at !== target) copy.element.contentWindow.postMessage({ seek: target }, '*');
  }

  #show(copy) {
    clearTimeout(this.#slowTimer);
    this.#front?.element.remove();
    this.#front = copy;
    if (this.#next === copy) this.#next = null;
    copy.element.classList.add('shown');
    this.frame = copy.at;
    this.#on.onFrame(this.frame);
    this.#state();
  }

  // Messages come from untrusted pages: they are matched to a copy and only read as numbers and text.
  #receive({ source, data }) {
    const copy = [this.#front, this.#next, this.#spare].find((c) => c && c.element.contentWindow === source);
    if (!copy || !data || typeof data !== 'object') return;

    if (data.type === 'problem' && copy !== this.#spare) {
      if (data.missing) this.#on.onProblem({ missing: String(data.missing).slice(0, 200) });
      else this.#on.onProblem({ message: String(data.message).slice(0, 300), line: Number(data.line) || null });
    } else if (data.type === 'ready') {
      copy.ready = true;
      this.#move(copy, copy.target);
    } else if (data.type === 'frame' && Number.isInteger(data.frame)) {
      copy.at = data.frame;
      if (copy === this.#front) {
        this.frame = copy.at;
        this.#on.onFrame(this.frame);
      } else if (copy === this.#next && copy.at >= copy.target) {
        this.#show(copy);
        if (this.#wanted !== copy.at) this.seek(this.#wanted);
        else this.#restartClock(copy.at);
      }
    }
  }

  #state() {
    this.#on.onState({ loading: !this.#front, playing: this.playing });
  }

  #place(element) {
    // Fills the holder to the last fraction of a pixel, so its background never shows at an edge
    const { width, height } = this.#holder.getBoundingClientRect();
    const scale = Math.max(width / this.#size.width, height / this.#size.height);
    element.style.width = `${this.#size.width}px`;
    element.style.height = `${this.#size.height}px`;
    element.style.transform = `scale(${scale})`;
  }

  #fit() {
    for (const copy of [this.#front, this.#next, this.#spare]) if (copy) this.#place(copy.element);
  }
}

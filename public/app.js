import { CodeEditor } from './js/code-editor.js';
import { findFields, fold, maskPrivate, setField, unfold, warningsFor } from './js/html-tools.js';
import { Preview } from './js/preview.js';
import {
  FORMATS, SHAPES, NeedsKeyError, dimensions, errorFrom, estimate, formatBytes, formatLimit, formatTime, measureSpeed, renderVideo, waysToFit
} from './js/render.js';
import * as store from './js/store.js';
import { BLANK_PAGE, TEMPLATES, loadTemplate } from './js/templates.js';

const $ = (id) => document.getElementById(id);
const bench = $('bench');
const form = $('settings');

const DEFAULTS = {
  format: 'mp4', transparent: false, shape: 'landscape', size: 1080, customWidth: 1920, customHeight: 1080,
  duration: 6, fps: 30, quality: 'fast', deviceMode: 'desktop',
  hideSelectors: '.control-bar, .controls, .playbar, .playback-controls, .gsap-devtools, .bannerify-controls, .bannerify-playbar, [class*="control-bar"], [class*="playbar"]'
};

// What the server allows. Replaced by its real answer as soon as that arrives.
let server = {
  maxUploadMb: 4, accessKeyRequired: false, renderingEnabled: true, timeLimitSeconds: 285,
  formats: Object.keys(FORMATS), gifLimits: { maxEdge: 960, maxFps: 25, maxDuration: 15 }, ai: false, sharing: false
};

// The open project. `file` is only set for ZIP files, which have no editable code.
let project = { name: 'video', template: null, html: '', file: null, madeWithAi: false, shared: false, settings: { ...DEFAULTS } };
let ownProject = null; // the visitor's saved project, while a shared page is open that will take its place
let currentVideo = null;
let rendering = null; // AbortController of the running render

/** Creates an element: h('p', { className: 'x' }, 'text', child) */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('aria-')) element.setAttribute(name, value);
    else element[name] = value;
  }
  element.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
  return element;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  svg.classList.add('icon');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const button = (label, onclick, { iconName, className = 'button', ...props } = {}) =>
  h('button', { type: 'button', className, onclick, ...props }, iconName && icon(iconName), label);

function debounce(action, wait) {
  let timer = 0;
  const run = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => action(...args), wait);
  };
  run.cancel = () => clearTimeout(timer);
  return run;
}

/* Messages */

let toastTimer = 0;
function toast(message, action, { stay = false } = {}) {
  clearTimeout(toastTimer);
  const close = () => { $('toast').hidden = true; };
  $('toast').replaceChildren(h('p', {}, message),
    ...(action ? [button(action.label, () => { close(); action.run(); })] : []),
    button('', close, { iconName: 'close', className: 'icon-button', 'aria-label': 'Close' }));
  $('toast').hidden = false;
  if (!stay) toastTimer = setTimeout(close, action ? 12000 : 6000);
}

/* Tabs */

function setTab(tab) {
  bench.dataset.tab = tab;
  for (const item of document.querySelectorAll('.tabs button')) {
    item.setAttribute('aria-selected', item.dataset.tab === tab);
    item.tabIndex = item.dataset.tab === tab ? 0 : -1;
  }
}

function setView(view) {
  bench.dataset.view = view;
  for (const item of document.querySelectorAll('.switch button')) {
    item.setAttribute('aria-selected', item.dataset.view === view);
    item.tabIndex = item.dataset.view === view ? 0 : -1;
  }
  if (view === 'video') {
    preview.pause();
    if (!$('player').firstChild) showLatestVideo();
    if (!wide.matches) document.querySelector('.stage-area').scrollIntoView();
  } else {
    $('player').querySelector('video')?.pause();
  }
}

for (const list of document.querySelectorAll('[role="tablist"]')) {
  list.addEventListener('click', ({ target }) => {
    if (target.dataset.tab) setTab(target.dataset.tab);
    if (target.dataset.view) setView(target.dataset.view);
  });
  list.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const items = [...list.children].filter((item) => item.offsetParent);
    const next = items[(items.indexOf(document.activeElement) + step + items.length) % items.length];
    next.focus();
    next.click();
  });
}

// From tablet size on, the export settings are always visible and stop being a tab
const wide = matchMedia('(min-width: 768px)');
function onWidth() {
  const panel = $('panel-export');
  if (wide.matches) {
    panel.removeAttribute('role');
    if (bench.dataset.tab === 'export') setTab('templates');
  } else {
    panel.setAttribute('role', 'tabpanel');
  }
}
wide.addEventListener('change', onWidth);

/* Preview */

const preview = new Preview($('frame'), {
  onFrame(frame) {
    localStorage.removeItem('previewStarting');
    $('scrubber').value = frame;
    showTime(frame);
  },
  onState({ loading, playing }) {
    $('frame').classList.toggle('empty', loading);
    $('play').replaceChildren(icon(playing ? 'pause' : 'play'));
    $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  },
  onProblem: addProblem
});

function showTime(frame) {
  const seconds = frame / project.settings.fps;
  const whole = Math.floor(seconds);
  const text = `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}.${String(Math.floor((seconds - whole) * 100)).padStart(2, '0')}`;
  $('time').textContent = text;
  $('frame-number').textContent = frame + 1;
  $('scrubber').setAttribute('aria-valuetext', `${seconds.toFixed(2)} seconds, frame ${frame + 1}`);
}

/** The same style the renderer adds to every page. */
const hideCss = (selectors) => (selectors.trim() ? `${selectors} { display: none !important; }` : '');

let problems = [];
function showProblems() {
  $('problems').replaceChildren(...problems.map((problem) => h('li', { className: problem.error ? 'error' : '' },
    h('span', {}, problem.text),
    problem.line && button(`Line ${problem.line}`, () => { setTab('code'); editor.goToLine(problem.line); }, { className: '' }))));
}
function addProblem({ message, line, missing, slow }) {
  let problem;
  if (slow) problem = { text: 'The preview is still loading. A script that never ends or a slow file can cause this.' };
  else if (missing) {
    const local = !/^(?:[a-z]+:)?\/\//i.test(missing);
    problem = { error: true, text: `${missing} did not load.${local ? ' If it is a file next to your page, put both in a ZIP and open that.' : ''}` };
  } else problem = { error: true, text: `Script error: ${message}`, line };
  if (problems.length >= 5 || problems.some((p) => p.text === problem.text)) return;
  problems.push(problem);
  showProblems();
}

function refreshPreview({ fromStart = false } = {}) {
  const { settings, html, file } = project;
  problems = file ? [] : warningsFor(html).map((text) => ({ text }));
  if (project.shared) problems.unshift({ text: 'Somebody shared this page with you. It was not made by this site.' });
  if (project.madeWithAi) problems.unshift({ text: 'Made with AI. Check the text and the motion before you use it.' });
  showProblems();

  const size = dimensions(settings);
  $('frame').style.setProperty('--ratio', size.width / size.height);
  $('frame').classList.toggle('transparent', settings.transparent);
  $('stage-size').textContent = `${size.width} × ${size.height}`;
  const total = Math.max(1, Math.round(settings.duration * settings.fps));
  $('scrubber').max = total - 1;
  $('frame-total').textContent = total;
  drawRuler(settings.duration);

  if (file) {
    preview.clear();
    showNote(icon('zip'), h('p', {}, h('strong', {}, file.name), `${formatBytes(file.size)}. A ZIP project has no live preview, but it renders like any other page.`));
  } else {
    showNote();
    preview.load(html, { ...settings, ...size, css: hideCss(settings.hideSelectors), fromStart }).catch(() => {
      showNote(h('p', {}, 'The preview did not load. Check your connection.'), button('Try again', () => refreshPreview()));
    });
  }
  for (const control of $('transport').querySelectorAll('button, input')) control.disabled = Boolean(file);
}
const refreshPreviewSoon = debounce(refreshPreview, 350);

function showNote(...content) {
  $('stage-note').replaceChildren(...content);
  $('stage-note').hidden = !content.length;
}

function drawRuler(duration) {
  const labelEvery = [0.5, 1, 2, 5, 10, 15].find((step) => duration / step <= 7) || 15;
  const marks = [];
  const markEvery = labelEvery / (labelEvery === 15 ? 3 : labelEvery === 2 ? 4 : 5);
  for (let i = 0; i * markEvery <= duration + 0.001; i++) {
    const time = i * markEvery;
    const labelled = Math.abs(time / labelEvery - Math.round(time / labelEvery)) < 0.001;
    const left = `${(time / duration) * 100}%`;
    const mark = h('i', { className: labelled ? 'long' : '' });
    mark.style.left = left;
    marks.push(mark);
    if (!labelled) continue;
    const label = h('span', { className: time / duration > 0.97 ? 'last' : '' }, `${Math.round(time * 10) / 10}s`);
    label.style.left = left;
    marks.push(label);
  }
  $('ruler-marks').replaceChildren(...marks);
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const togglePlay = () => (preview.playing ? preview.pause() : preview.play());
$('play').addEventListener('click', togglePlay);
$('to-start').addEventListener('click', () => preview.seek(0));
$('step-back').addEventListener('click', () => { preview.pause(); preview.seek(preview.frame - 1); });
$('step-forward').addEventListener('click', () => { preview.pause(); preview.seek(preview.frame + 1); });
$('scrubber').addEventListener('input', ({ target }) => {
  preview.pause();
  preview.seek(Number(target.value));
  showTime(Number(target.value));
});
$('guides-toggle').addEventListener('click', ({ currentTarget }) => {
  const on = $('guides').hidden;
  $('guides').hidden = !on;
  currentTarget.setAttribute('aria-pressed', on);
});

/* Project */

const editor = new CodeEditor($('code-editor'), (html) => {
  project.html = html;
  showFields();
  refreshPreviewSoon();
  showEstimate();
  saveSoon();
});

function openProject(next, { tab, onUndo } = {}) {
  const previous = project;
  const replacesWork = previous.edited && next !== previous;
  project = { id: Date.now(), name: 'video', template: null, html: '', file: null, madeWithAi: false, shared: false, edited: false, ...next };
  project.settings = { ...DEFAULTS, ...next.settings };
  refreshPreviewSoon.cancel();
  preview.pause();
  editor.value = project.html;
  $('code-editor').hidden = Boolean(project.file);
  $('code-empty').hidden = !project.file;
  $('code-empty').textContent = 'A ZIP project is rendered as it is, so there is no code to edit here. To edit a page, open its HTML file on its own.';
  showFields();
  showTemplates();
  fillSettings();
  setView('preview');
  if (tab) setTab(tab);
  if (!currentVideo) $('player').replaceChildren(); // its sample belongs to the last template
  refreshPreview({ fromStart: true });
  // A shared page only replaces the project saved in this browser once it is changed
  if (!project.shared || project.edited) saveSoon();
  if (replacesWork) {
    toast('Your last project was replaced.', { label: 'Undo', run: () => {
      const undone = project;
      openProject(previous);
      onUndo?.(undone);
    } });
  }
}

function takeBackOwn(own) {
  if (ownProject === own) ownProject = null; // it was not moved yet; what is kept may be yet another project
  else store.restoreOwn(own).catch(() => {});
}

/** Offers the visitor's project that a shared page took, or will take, the place of. */
function offerOwn(own, options) {
  toast('Your own last project is still here.', { label: 'Open it', run: () => {
    takeBackOwn(own);
    openProject(own, { onUndo: (undone) => {
      ownProject = undone;
      offerOwn(undone, options);
    } });
  } }, options);
}

const markEdited = () => { project.edited = true; };
$('code-editor').addEventListener('input', markEdited);
$('fields').addEventListener('input', markEdited);

async function openTemplate(template) {
  try {
    const html = template ? await loadTemplate(template.id) : BLANK_PAGE;
    // Format, quality and the rest stay as chosen; the template only brings what it needs
    const { shape, duration, format, transparent } = { format: 'mp4', transparent: false, shape: 'landscape', duration: 4, ...template?.settings };
    openProject({
      name: template?.id ?? 'my-animation',
      template: template?.id ?? 'blank',
      html,
      settings: settingsFor({ ...project.settings, shape, duration, format, transparent })
    });
    if (!reducedMotion.matches) preview.play();
  } catch (err) {
    toast(err.message);
  }
}

async function openFile(file) {
  if (!file) return;
  const extension = file.name.split('.').pop().toLowerCase();
  if (!['html', 'htm', 'zip'].includes(extension)) return toast('Only .html and .zip files can be opened.');
  if (file.size > server.maxUploadMb * 1024 * 1024) {
    return toast(`This file is ${formatBytes(file.size)}. The limit is ${server.maxUploadMb} MB.`);
  }
  const name = file.name.replace(/\.[^.]+$/, '') || 'video';
  const settings = { ...project.settings, transparent: false };
  if (extension === 'zip') return openProject({ name, file, settings }, { tab: wide.matches ? undefined : 'export' });
  const html = await file.text();
  openProject({ name, html, settings }, { tab: findFields(html).length ? 'edit' : 'code' });
  if (!reducedMotion.matches) preview.play();
}

$('open-file').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', ({ target }) => {
  openFile(target.files[0]);
  target.value = '';
});

let dragDepth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
window.addEventListener('dragenter', (event) => { if (hasFiles(event) && ++dragDepth) $('drop-target').hidden = false; });
window.addEventListener('dragleave', (event) => { if (hasFiles(event) && --dragDepth <= 0) $('drop-target').hidden = true; });
window.addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  $('drop-target').hidden = true;
  openFile(event.dataTransfer.files[0]);
});

const fileName = (name = project.name) => name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'video';

function download(blob, name) {
  const link = h('a', { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

for (const save of document.querySelectorAll('.save-html')) {
  save.addEventListener('click', () => {
    if (project.file) download(project.file, project.file.name);
    else download(new Blob([project.html], { type: 'text/html' }), `${fileName()}.html`);
  });
}

const saveSoon = debounce(async () => {
  if (location.search) history.replaceState(null, '', '/'); // from here on this is the visitor's own copy
  const own = ownProject;
  ownProject = null; // before the save ends, because "Open it" and Undo may set it meanwhile
  try {
    await store.saveProject(project, own);
    $('save-state').textContent = 'Saved in this browser';
  } catch {
    ownProject ||= own;
    $('save-state').textContent = 'Not saved: browser storage is off or full';
  }
}, 500);

/* Templates */

function showTemplates() {
  const card = (template) => h('li', {}, h('button', {
    type: 'button',
    'aria-pressed': project.template === (template?.id ?? 'blank'),
    onclick: () => openTemplate(template)
  },
  template
    ? h('img', { src: `/samples/${template.id}.webp`, alt: '', width: 320, height: 180, className: template.settings.transparent ? 'checker' : '' })
    : h('span', { className: 'blank' }, '<html>'),
  h('strong', {}, template?.name ?? 'Blank page'),
  h('small', {}, template?.about ?? 'One line of text to build on')));
  $('templates').replaceChildren(...TEMPLATES.map(card), card(null));
}

/* Quick fields */

function showFields() {
  const holder = $('fields');
  const fields = project.file ? [] : findFields(project.html);
  if (!fields.length) {
    holder.replaceChildren(h('p', { className: 'empty' }, project.file
      ? 'A ZIP project is rendered as it is, so there is nothing to edit here.'
      : 'This page has no quick fields yet. Mark a text or a colour in the code and it shows up here:'),
    project.file ? '' : h('p', { className: 'empty' }, h('code', {}, '<h1 data-edit="Headline">Hello</h1>')),
    project.file ? '' : h('p', { className: 'empty' }, h('code', {}, '--accent: #ff7a1a; /* Accent */')));
    return;
  }

  // Typing in a field ends up here again: keep the inputs, or the cursor would jump
  const key = fields.map((field) => `${field.kind}:${field.name}`).join('\n');
  if (holder.dataset.key === key && holder.querySelector('input')) {
    holder.querySelectorAll('input').forEach((input, i) => {
      if (input !== document.activeElement) input.value = order(fields)[i].value;
    });
    return;
  }
  holder.dataset.key = key;
  const change = (field) => ({ target }) => {
    project.html = setField(project.html, field, target.value);
    editor.value = project.html;
    refreshPreviewSoon();
    saveSoon();
  };
  const texts = fields.filter((field) => field.kind === 'text');
  const colors = fields.filter((field) => field.kind === 'color');
  holder.replaceChildren(h('div', { className: 'fields' },
    ...texts.map((field) => h('label', { className: 'field' }, field.name,
      h('input', { type: 'text', value: field.value, oninput: change(field) }))),
    colors.length > 0 && h('h2', {}, 'Colours'),
    colors.length > 0 && h('div', { className: 'colors' }, ...colors.map((field) => h('label', { className: 'color' },
      h('input', { type: 'color', value: field.value, oninput: change(field) }), field.name)))));
}
const order = (fields) => [...fields.filter((f) => f.kind === 'text'), ...fields.filter((f) => f.kind === 'color')];

/* Export settings */

/** Makes settings fit their format, for example after switching to GIF. */
function settingsFor(settings) {
  const format = FORMATS[settings.format];
  const fixed = { ...settings };
  if (!format.sizes.includes(fixed.size)) fixed.size = format.sizes[0];
  if (!format.rates.includes(fixed.fps)) fixed.fps = format.rates[1];
  if (fixed.format !== 'webm') fixed.transparent = false;
  const clamp = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback);
  const gif = fixed.format === 'gif';
  fixed.duration = clamp(fixed.duration, 0.5, gif ? server.gifLimits.maxDuration : 60, 6);
  fixed.customWidth = clamp(fixed.customWidth, 128, gif ? server.gifLimits.maxEdge : 3840, 960);
  fixed.customHeight = clamp(fixed.customHeight, 128, gif ? server.gifLimits.maxEdge : 3840, 540);
  return fixed;
}

function choices(holder, name, values, label) {
  const key = values.join();
  if (holder.dataset.key === key) return;
  holder.dataset.key = key;
  holder.replaceChildren(...values.map((value) => h('label', {}, h('input', { type: 'radio', name, value }), h('span', {}, label(value)))));
}

function fillSettings() {
  const { settings } = project;
  const format = FORMATS[settings.format];
  choices($('sizes'), 'size', format.sizes, (size) => `${size}p`);
  choices($('rates'), 'fps', format.rates, (rate) => String(rate));
  for (const name of ['format', 'shape', 'size', 'fps', 'quality', 'deviceMode']) form.elements[name].value = settings[name];
  for (const name of ['customWidth', 'customHeight', 'duration', 'hideSelectors']) {
    if (document.activeElement !== form.elements[name]) form.elements[name].value = settings[name];
  }
  if (document.activeElement !== form.elements.name) form.elements.name.value = project.name;
  form.elements.transparent.checked = settings.transparent;

  const gif = settings.format === 'gif';
  $('duration').max = $('duration-slider').max = gif ? server.gifLimits.maxDuration : 60;
  $('duration-slider').value = settings.duration;
  $('duration-slider').style.setProperty('--filled', `${((settings.duration - 1) / ($('duration').max - 1)) * 100}%`);
  $('format-hint').textContent = format.hint;
  $('shape-hint').textContent = SHAPES[settings.shape].hint;
  $('quality-hint').textContent = settings.quality === 'fast'
    ? 'Draws at 70% of the size and scales up. Good for most videos.'
    : 'Draws every pixel. Sharper small text, but slower.';
  $('transparent-row').hidden = settings.format !== 'webm';
  $('size-row').hidden = settings.shape === 'custom';
  $('custom-size').hidden = settings.shape !== 'custom';
  for (const input of form.elements.format) input.disabled = !server.formats.includes(input.value);
  showEstimate();
}

function changeSettings(change) {
  project.settings = settingsFor({ ...project.settings, ...change });
  fillSettings();
  refreshPreviewSoon();
  saveSoon();
}

form.addEventListener('submit', (event) => event.preventDefault());
form.addEventListener('input', ({ target }) => {
  if (target.id === 'duration-slider') return changeSettings({ duration: Number(target.value) });
  if (target.name === 'name') {
    project.name = target.value;
    return saveSoon();
  }
  // Half-typed numbers wait for the change event
  if (target.type === 'number') return;
  const value = target.type === 'checkbox' ? target.checked : target.value;
  changeSettings({ [target.name]: ['size', 'fps'].includes(target.name) ? Number(value) : value });
});
form.addEventListener('change', ({ target }) => {
  if (target.type !== 'number') return;
  changeSettings({ [target.name]: target.valueAsNumber });
  target.value = project.settings[target.name]; // shows the number that was really taken
});

/* Render */

const lastSpeed = () => Number(localStorage.getItem('renderSpeed')) || null;

function showEstimate() {
  const settings = { ...project.settings, ...dimensions(project.settings) };
  const { low, high, measured } = estimate(settings, lastSpeed());
  const frames = Math.max(1, Math.round(settings.duration * settings.fps));
  const from = formatTime(low);
  const to = formatTime(high);
  $('estimate').classList.remove('error');
  $('estimate').replaceChildren(`${frames} frames, ${FORMATS[settings.format].name}`, h('span', {}, measured
    ? `About ${to}, going by your last render`
    : `A first guess: ${from === to ? to : `${from} to ${to}`}`));

  const limit = server.timeLimitSeconds;
  const warning = $('limit-warning');
  warning.hidden = high < limit;
  if (warning.hidden) return;
  warning.replaceChildren(
    h('p', {}, `${low > limit ? 'This takes longer than' : 'This may not fit in'} the server's limit of ${formatLimit(limit)} per video.`),
    h('div', {}, ...waysToFit(settings, lastSpeed(), limit * 0.95).map(({ label, change }) => button(label, () => changeSettings(change))))
  );
}

function showBusy(busy) {
  $('render-idle').hidden = busy;
  $('render-busy').hidden = !busy;
}

async function render() {
  if (rendering) return;
  if (!server.renderingEnabled) return failRender('Rendering is switched off on this server for now. The preview and the samples still work.');
  if (server.accessKeyRequired && !sessionStorage.getItem('accessKey')) return askForKey();

  const { name, html, file } = project;
  const settings = { ...project.settings, ...dimensions(project.settings) };
  const upload = file || new Blob([html], { type: 'text/html' });
  if (!file && !html.trim()) return failRender('There is no page to render. Pick a template or open a file.');
  if (upload.size > server.maxUploadMb * 1024 * 1024) return failRender(`This page is larger than the limit of ${server.maxUploadMb} MB.`);

  rendering = new AbortController();
  let firstFrame = null;
  let milliseconds = 0;
  const startedAt = Date.now();
  const show = (percent, message) => {
    $('render-progress').value = percent;
    $('render-percent').textContent = `${Math.round(percent)}%`;
    if ($('render-status').textContent !== message) $('render-status').textContent = message;
    document.title = `${Math.round(percent)}% rendered`;
  };
  const title = document.title;
  show(0, 'Uploading');
  showBusy(true);
  $('cancel-button').focus({ preventScroll: true });
  // A phone that goes to sleep would drop the connection and lose the video
  const wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);

  try {
    const video = await renderVideo({
      file: upload,
      fileName: file ? file.name : 'index.html',
      fields: {
        width: settings.width, height: settings.height, duration: settings.duration, fps: settings.fps,
        deviceMode: settings.deviceMode, renderQuality: settings.quality, hideSelectors: settings.hideSelectors,
        format: settings.format, transparent: settings.transparent
      },
      accessKey: sessionStorage.getItem('accessKey'),
      signal: rendering.signal,
      onProgress({ percent, message, frame, totalFrames, secondsLeft }) {
        if (!frame) return show(percent, message.replace(/\.+$/, ''));
        firstFrame ??= { frame, at: performance.now() };
        if (frame > firstFrame.frame) milliseconds = (performance.now() - firstFrame.at) / (frame - firstFrame.frame);
        show(percent, `Frame ${frame} of ${totalFrames}${secondsLeft > 0 ? `, about ${formatTime(secondsLeft)} left` : ''}`);
      }
    });
    if (milliseconds) localStorage.setItem('renderSpeed', measureSpeed(settings, milliseconds));
    await finishVideo({ id: startedAt, name: fileName(name), blob: video, seconds: Math.round((Date.now() - startedAt) / 1000), settings });
  } catch (err) {
    if (err instanceof NeedsKeyError) {
      sessionStorage.removeItem('accessKey');
      askForKey('That key is not accepted any more. Enter it again.');
    } else if (rendering.signal.aborted) {
      toast('Render cancelled.');
    } else {
      failRender(err instanceof TypeError ? 'The connection to the server was lost. Check your network and try again.' : err.message);
    }
  } finally {
    rendering = null;
    wakeLock?.release();
    document.title = title;
    showBusy(false);
    if (!$('estimate').classList.contains('error')) showEstimate();
    if (document.activeElement === document.body) $('render-button').focus({ preventScroll: true });
  }
}

function failRender(message) {
  $('estimate').classList.add('error');
  $('estimate').textContent = message;
}

$('render-button').addEventListener('click', render);
$('cancel-button').addEventListener('click', () => rendering?.abort());
window.addEventListener('beforeunload', (event) => { if (rendering) event.preventDefault(); });

/* Access key */

function askForKey(message = '') {
  $('key-error').textContent = message;
  $('key-input').value = '';
  $('key-dialog').showModal();
  $('key-input').focus();
}

$('key-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const key = $('key-input').value.trim();
  $('key-error').textContent = '';
  try {
    const response = await fetch('/api/access', { headers: { 'X-Access-Key': key } });
    if (response.status === 401) {
      $('key-error').textContent = 'This key is not right. Check it and try again.';
      return $('key-input').select();
    }
    if (!response.ok) throw await errorFrom(response);
    sessionStorage.setItem('accessKey', key);
    $('key-dialog').close();
    render();
  } catch (err) {
    $('key-error').textContent = err instanceof TypeError ? 'The server did not answer. Check your network and try again.' : err.message;
  }
});
$('key-sample').addEventListener('click', () => {
  $('key-dialog').close();
  showVideo(null);
  setView('video');
  playVideo();
});

/* Finished videos */

let videoUrl = null;
const posterUrls = new Map();
function posterUrl({ id, poster }) {
  if (poster && !posterUrls.has(id)) posterUrls.set(id, URL.createObjectURL(poster));
  return posterUrls.get(id);
}

/** Draws a small picture of the video for the list and the player. */
async function makePoster(blob, time) {
  const url = URL.createObjectURL(blob);
  try {
    let source;
    if (blob.type === 'image/gif') {
      source = h('img', { src: url });
      await source.decode();
    } else {
      source = h('video', { src: url, muted: true, playsInline: true, preload: 'auto' });
      await new Promise((resolve, reject) => {
        source.onloadeddata = () => { source.currentTime = Math.min(time, source.duration / 2 || 0); };
        source.onseeked = resolve;
        source.onerror = reject;
        setTimeout(reject, 5000);
      });
    }
    const width = source.videoWidth || source.naturalWidth;
    const height = source.videoHeight || source.naturalHeight;
    const scale = Math.min(1, 640 / Math.max(width, height));
    return await snapshot(source, width * scale, height * scale, 'image/webp');
  } catch {
    return null; // the video itself is fine, only its picture is missing
  } finally {
    URL.revokeObjectURL(url);
  }
}

function snapshot(source, width, height, type) {
  const canvas = h('canvas', { width: Math.round(width), height: Math.round(height) });
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.85));
}

async function finishVideo(video) {
  video.poster = await makePoster(video.blob, video.settings.duration / 2);
  let kept = true;
  await store.saveVideo(video).catch(() => { kept = false; });
  await showVideo(video);
  setView('video');
  playVideo();
  if (!kept) toast('This browser has no room to keep the video, so download it before you leave.');
}

async function showLatestVideo() {
  const [latest] = await store.listVideos().catch(() => []);
  await showVideo(latest || null);
}

/** Shows a finished video, or a sample when there is none. */
async function showVideo(video) {
  currentVideo = video;
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = video && URL.createObjectURL(video.blob);
  const videos = await store.listVideos().catch(() => []);

  if (!video) {
    const template = TEMPLATES.find(({ id }) => id === project.template) || TEMPLATES[0];
    const format = template.settings.format || 'mp4';
    showPlayer({ url: `/samples/${template.id}.${format}`, transparent: template.settings.transparent });
    if (!reducedMotion.matches) playVideo(); // the first frame of a sample is still empty
    $('result').replaceChildren(
      h('p', { className: 'result-title' }, `Sample: ${template.name}`),
      h('p', { className: 'hint' }, 'This file was rendered by this app from the unedited template. Your own videos show up here.'),
      ...recentList(videos)
    );
    return;
  }

  const { settings, blob } = video;
  const format = FORMATS[settings.format];
  const name = `${video.name}.${settings.format}`;
  const image = settings.format === 'gif';
  showPlayer({ url: videoUrl, poster: posterUrl(video), image, transparent: settings.transparent });
  const file = new File([blob], name, { type: blob.type });
  $('result').replaceChildren(
    h('p', { className: 'result-title' }, name),
    h('p', { className: 'hint' }, `${formatBytes(blob.size)}, ${settings.width} × ${settings.height}, ${settings.duration} s at ${settings.fps} fps. Rendered in ${video.seconds} s.`),
    h('div', { className: 'result-actions' },
      h('a', { className: 'button download', href: videoUrl, download: name }, icon('save'), `Download ${format.name}`),
      navigator.canShare?.({ files: [file] }) && button('Share file', () => navigator.share({ files: [file] }).catch(() => {}), { iconName: 'share' }),
      !image && button('Save this frame', saveFrame, { iconName: 'image', title: 'Save the frame you see as a PNG picture' }),
      button('', removeVideo, { iconName: 'bin', 'aria-label': 'Delete this video from the browser', title: 'Delete this video from the browser' })),
    ...recentList(videos)
  );
}

// Autoplay may be blocked; the player's own button still works
const playVideo = () => $('player').querySelector('video')?.play().catch(() => {});

function showPlayer({ url, poster, image, transparent }) {
  const player = $('player');
  player.classList.toggle('transparent', Boolean(transparent));
  player.replaceChildren(image
    ? h('img', { src: url, alt: 'The finished GIF' })
    : h('video', {
      src: url, controls: true, loop: true, playsInline: true, muted: true, preload: 'metadata',
      poster: poster || '',
      onerror: () => player.replaceChildren(h('p', { className: 'empty' }, 'This browser cannot play this file. You can still download it.'))
    }));
}

function recentList(videos) {
  if (!videos.length || (videos.length === 1 && currentVideo)) return [];
  return [h('div', { className: 'recent' }, h('h2', {}, 'Recent videos in this browser'), h('ul', {}, ...videos.map((video) => h('li', {},
    h('button', { type: 'button', 'aria-current': video.id === currentVideo?.id, onclick: () => showVideo(video) },
      h('img', { src: posterUrl(video) || '/favicon.svg', alt: '' }),
      h('span', {}, video.name),
      h('span', {}, `${FORMATS[video.settings.format].name}, ${formatBytes(video.blob.size)}`))))))];
}

async function saveFrame() {
  const video = $('player').querySelector('video');
  if (!video?.videoWidth) return toast('Wait until the video is loaded, then try again.');
  const picture = await snapshot(video, video.videoWidth, video.videoHeight, 'image/png');
  download(picture, `${currentVideo.name}-${video.currentTime.toFixed(2)}s.png`);
}

async function removeVideo() {
  const removed = currentVideo;
  await store.deleteVideo(removed.id).catch(() => {});
  const [next] = await store.listVideos().catch(() => []);
  await showVideo(next || null);
  toast('Video deleted.', { label: 'Undo', run: async () => { await store.saveVideo(removed).catch(() => {}); showVideo(removed); } });
}

/* AI */

function setUpAi(aiForm, change) {
  const submit = aiForm.querySelector('button');
  const prompt = aiForm.querySelector('textarea');
  const error = aiForm.querySelector('.form-error');
  const label = submit.textContent;
  aiForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (change && project.file) {
      error.textContent = 'AI can only change a single HTML page, not a ZIP project.';
      return;
    }
    error.textContent = '';
    submit.disabled = true;
    submit.textContent = change ? 'Changing the page' : 'Making the page';
    const from = project;
    const { text, data } = fold(from.html);
    const { texts: [description, page], restore } = maskPrivate(prompt.value, change ? text : '');
    try {
      const { width, height } = dimensions(from.settings);
      const response = await fetch('/api/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: description, html: change ? page : undefined, width, height, duration: from.settings.duration })
      });
      if (!response.ok) throw await errorFrom(response);
      const answer = await response.json();
      const html = unfold(restore(answer.html), change ? data : []);
      if (project !== from) return toast('You opened another project, so the AI page was not used.');
      openProject({
        name: change ? from.name : 'ai-animation',
        html,
        madeWithAi: true,
        edited: true,
        settings: change ? from.settings : { ...from.settings, transparent: false }
      }, { tab: 'edit' });
      prompt.value = '';
      if (!reducedMotion.matches) preview.play();
      toast(change ? 'Page changed by AI.' : 'Page made by AI.', { label: 'Undo', run: () => openProject(from) });
    } catch (err) {
      error.textContent = err instanceof TypeError ? 'The server did not answer. Check your network and try again.' : err.message;
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  });
}
setUpAi($('ai-create'), false);
setUpAi($('ai-change'), true);

/* Share link */

let lastShare = { content: '', url: '' };

for (const share of document.querySelectorAll('.share-link')) {
  share.addEventListener('click', () => {
    if (project.file) return toast('Only a single HTML page can be shared, not a ZIP project.');
    showShare(lastShare.content === sharedContent() ? lastShare.url : '');
    $('share-dialog').showModal();
  });
}

const sharedContent = () => JSON.stringify({ html: project.html, settings: project.settings });

function showShare(url) {
  $('share-error').textContent = '';
  $('share-url').value = url;
  $('share-result').hidden = $('share-copy').hidden = !url;
  $('share-create').hidden = Boolean(url);
}

$('share-create').addEventListener('click', async ({ currentTarget: create }) => {
  const content = sharedContent();
  create.disabled = true;
  $('share-error').textContent = '';
  try {
    const response = await fetch('/api/share', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: content });
    if (!response.ok) throw await errorFrom(response);
    const { id } = await response.json();
    lastShare = { content, url: `${location.origin}/?s=${encodeURIComponent(id)}` };
    showShare(lastShare.url);
    await copyLink();
  } catch (err) {
    $('share-error').textContent = err instanceof TypeError ? 'The server did not answer. Check your network and try again.' : err.message;
  } finally {
    create.disabled = false;
  }
});

async function copyLink() {
  const copy = $('share-copy');
  copy.focus();
  try {
    await navigator.clipboard.writeText($('share-url').value);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy link'; }, 2500);
  } catch {
    $('share-url').select(); // no clipboard access: ready to be copied by hand
  }
}
$('share-copy').addEventListener('click', copyLink);

async function openShared(id) {
  const response = await fetch(`/api/share/${encodeURIComponent(id)}`);
  if (!response.ok) throw await errorFrom(response);
  const { html, settings } = await response.json();
  openProject({ name: 'shared-page', html, shared: true, settings: settingsFor({ ...DEFAULTS, ...settings }) });
}

for (const close of document.querySelectorAll('.dialog-close')) {
  close.addEventListener('click', () => close.closest('dialog').close());
}

/* Keyboard */

document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !document.querySelector('dialog[open]')) {
    if (event.target.type === 'number') event.target.blur(); // applies the number typed so far
    return render();
  }
  const busy = event.target.closest('button, input:not(#scrubber), textarea, a, summary, video, dialog');
  if (event.key === ' ' && !busy && bench.dataset.view === 'preview' && !project.file) {
    event.preventDefault();
    togglePlay();
  }
});

/* Start */

async function start() {
  onWidth();
  showTemplates();
  fetch('/api/health').then((response) => (response.ok ? response.json() : Promise.reject())).then((info) => {
    server = { ...server, ...info };
    $('ai-create').hidden = $('ai-change').hidden = !server.ai;
    for (const share of document.querySelectorAll('.share-link')) share.hidden = !server.sharing;
    fillSettings();
  }).catch(() => {}); // the defaults above are fine; a render reports its own errors

  // A page that did not get as far as its first frame last time may have frozen the browser
  const froze = Boolean(localStorage.getItem('previewStarting'));
  const saved = await store.loadProject().catch(() => null);
  let kept = await store.loadOwn().catch(() => null);
  if (kept?.id && kept.id === saved?.id) { // work on it went on in another tab, so the kept copy is an old one
    kept = null;
    store.restoreOwn(saved).catch(() => {});
  }
  const sharedId = new URLSearchParams(location.search).get('s');
  // Only one project is kept: untouched templates give way first, then changed shared pages
  const untouched = ({ template, edited }) => template && !edited;
  const own = saved && (!kept || untouched(kept) || !(saved.shared || untouched(saved))) ? saved : kept;
  // Set before the shared page is there, because a click on a template meanwhile is saved too
  if (sharedId && own === saved) ownProject = saved;
  try {
    if (sharedId) await openShared(sharedId);
  } catch (err) {
    history.replaceState(null, '', '/');
    toast(err instanceof TypeError ? 'The shared page did not load. Check your network and open the link again.' : err.message, null, { stay: true });
  }

  if (project.shared) {
    if (own) offerOwn(own, { stay: true });
  } else if (saved) {
    if (sharedId && own === saved) takeBackOwn(saved);
    openProject(saved);
    if (kept && !sharedId) offerOwn(kept); // with a link that did not work, its message comes first
  } else {
    return openTemplate(TEMPLATES[0]);
  }

  if (project.file) return;
  if (froze) {
    preview.clear();
    setTab('code');
    showNote(h('p', {}, 'The preview of this page did not start last time. Check its code for a script that never ends.'),
      button('Start the preview', () => refreshPreview()));
    return;
  }
  localStorage.setItem('previewStarting', '1'); // removed by the first frame, or by leaving a page that still responds
  addEventListener('pagehide', () => localStorage.removeItem('previewStarting'));
  if (!reducedMotion.matches) preview.play();
}
start();

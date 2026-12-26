const { callService, failure, useUp, visitorId } = require('./apps-service');

const MAX_SAVED = 300000; // characters, the limit of the storage
const LINKS_PER_DAY = 10;

const oneOf = (...values) => (value) => values.includes(value);
const inRange = (min, max) => (value) => typeof value === 'number' && value >= min && value <= max;
const SETTINGS = {
  format: oneOf('mp4', 'webm', 'gif'),
  transparent: oneOf(true, false),
  shape: oneOf('landscape', 'vertical', 'square', 'portrait', 'custom'),
  size: inRange(240, 1080),
  customWidth: inRange(128, 3840),
  customHeight: inRange(128, 3840),
  duration: inRange(0.1, 60),
  fps: inRange(1, 60),
  quality: oneOf('fast', 'high'),
  deviceMode: oneOf('desktop', 'mobile'),
  hideSelectors: (value) => typeof value === 'string' && value.length <= 2000
};

/** Keeps only what a scene consists of: { html, settings }. Everything else is dropped. */
function readScene(value) {
  if (typeof value?.html !== 'string' || !value.html.trim()) return null;
  const settings = {};
  for (const [name, isValid] of Object.entries(SETTINGS)) {
    if (isValid(value.settings?.[name])) settings[name] = value.settings[name];
  }
  return { html: value.html, settings };
}

async function saveScene(req) {
  const scene = readScene(req.body);
  if (!scene) throw failure(400, 'There is no page to share.');
  const content = JSON.stringify(scene);
  if (content.length > MAX_SAVED) throw failure(413, 'This page is too large to share. The limit is about 300 KB.');
  await useUp(req, `share:${visitorId(req)}`, LINKS_PER_DAY, `You can create ${LINKS_PER_DAY} links a day. Try again tomorrow.`);
  const answer = await callService(req, { op: 'save', content });
  if (!answer?.id) throw failure(503, 'The link could not be created. Please try again in a minute.');
  return String(answer.id);
}

async function loadScene(req) {
  const gone = () => failure(404, 'This link does not work any more. Shared pages are kept for 180 days.');
  if (!/^[\w-]{1,100}$/.test(req.params.id)) throw gone();
  const answer = await callService(req, { op: 'load', id: req.params.id });
  if (!answer) throw gone();
  let scene = null;
  try {
    scene = readScene(JSON.parse(answer.content));
  } catch {
    // handled below
  }
  if (!scene) throw gone();
  return scene;
}

module.exports = { saveScene, loadScene };

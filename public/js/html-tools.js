// Pure helpers for reading and changing the HTML source. No DOM here, so test/ can load this file too.

const DATA_URI = /(data:[\w.+-]+\/[\w.+-]+(?:;[\w=-]+)*;base64,)([A-Za-z0-9+/=]{400,})/g;
const FOLDED = /\(\d+ KB folded #(\d+)\)/g;

/** Replaces long embedded files with a short marker, so the code stays readable and quick to edit. */
export function fold(html) {
  const data = [];
  const text = html.replace(DATA_URI, (match, head, payload) => {
    data.push(payload);
    return `${head}(${Math.max(1, Math.round((payload.length * 0.75) / 1024))} KB folded #${data.length})`;
  });
  return { text, data };
}

export function unfold(text, data) {
  return text.replace(FOLDED, (marker, number) => data[number - 1] ?? marker);
}

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': '\u00a0' };
const decode = (text) => text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity]);
const encode = (text) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

// <h1 data-edit="Headline">Text</h1>
const TEXT_FIELD = /(<[a-z][\w-]*\b[^>]*\bdata-edit="([^"]+)"[^>]*>)([^<]*)(?=<)/gi;
// --accent: #ff7a1a; /* Accent */
const COLOR_FIELD = /(--[\w-]+\s*:\s*)(#[0-9a-f]{6})(\s*;\s*\/\*\s*([^*\n]+?)\s*\*\/)/gi;

/** The parts of a page that can be changed without touching code: [{ kind, name, value }]. */
export function findFields(html) {
  const fields = [];
  for (const [, , name, value] of html.matchAll(TEXT_FIELD)) fields.push({ kind: 'text', name, value: decode(value).trim() });
  for (const [, , value, , name] of html.matchAll(COLOR_FIELD)) fields.push({ kind: 'color', name, value: value.toLowerCase() });
  return fields.filter((field, i) => fields.findIndex((f) => f.kind === field.kind && f.name === field.name) === i);
}

export function setField(html, { kind, name }, value) {
  if (kind === 'text') {
    return html.replace(TEXT_FIELD, (match, tag, found) => (found === name ? tag + encode(value) : match));
  }
  return html.replace(COLOR_FIELD, (match, before, old, after, found) => (found === name ? before + value + after : match));
}

/** Things in the page that will not turn out the way the author may expect. */
export function warningsFor(html) {
  const code = html.replace(/<!--[\s\S]*?-->/g, '');
  const warnings = [];
  if (/<audio\b/i.test(code)) warnings.push('The video has no sound, so <audio> is left out.');
  if (/<video\b/i.test(code)) warnings.push('<video> elements play in real time and will not run smoothly in the result.');
  if (code.trim() && !/^\s*<!doctype/i.test(code)) {
    warnings.push('Add <!DOCTYPE html> as the first line. Without it the video can be laid out differently from this preview.');
  }
  return warnings;
}

/** The size the page is laid out at, in CSS pixels. Same rules as viewportFor() in src/renderer.js. */
export function layoutSize({ width, height, deviceMode }, html) {
  if (deviceMode !== 'mobile') return { width, height };
  // Phones lay a page without a viewport tag out at 980 px and shrink it
  const cssWidth = /<meta[^>]+name=["']?viewport/i.test(html) ? (height > width ? 360 : 640) : 980;
  return { width: cssWidth, height: Math.round(cssWidth * (height / width)) };
}

/** Puts a script in front of everything else without moving any line of the page. */
export function withFirstScript(html, code) {
  const doctype = html.match(/^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i)?.[0] ?? '';
  const literal = JSON.stringify(code).replace(/</g, '\\u003c');
  return `${doctype}<script>(0,eval)(${literal});document.currentScript.remove()</script>${html.slice(doctype.length)}`;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE = /(?:\+|\b0|\()\d[\d\s().-]{7,}\d/g;
const PRIVATE_FIELD = /name|e-?mail|phone|address/i;
const MASKED = /\[private (\d+)\]/g;

/**
 * Swaps personal details for "[private n]" before text goes to the AI service.
 * Returns { texts, restore }; restore() puts them back into the answer.
 */
export function maskPrivate(...texts) {
  const found = [];
  const mask = (value) => {
    if (!found.includes(value)) found.push(value);
    return `[private ${found.indexOf(value) + 1}]`;
  };
  const masked = texts.map((text) => text
    .replace(TEXT_FIELD, (match, tag, name, value) => (PRIVATE_FIELD.test(name) && value.trim() ? tag + mask(value) : match))
    .replace(EMAIL, mask)
    // Not inside styles and scripts, where long rows of digits are easing curves and paths
    .split(/(<(style|script|svg)\b[\s\S]*?<\/\2>)/i)
    .filter((part, i) => i % 3 !== 2)
    .map((part, i) => (i % 2 ? part : part.replace(PHONE, mask)))
    .join(''));
  return { texts: masked, restore: (text) => text.replace(MASKED, (marker, number) => found[number - 1] ?? marker) };
}

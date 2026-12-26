const zlib = require('zlib');
const AdmZip = require('adm-zip');

const MAX_FILES = 2000;
const MAX_UNPACKED_BYTES = 100 * 1024 * 1024;

/**
 * Turns an upload into an in-memory site: { files: Map<path, Buffer>, entry: path }.
 * Nothing from the archive touches the disk, so entry names cannot escape a folder.
 */
function loadTemplate(buffer, originalName) {
  if (!/\.zip$/i.test(originalName)) {
    return { files: new Map([['index.html', buffer]]), entry: 'index.html' };
  }

  let entries;
  try {
    entries = new AdmZip(buffer).getEntries().filter((e) => !e.isDirectory);
  } catch {
    throw new Error('The ZIP file could not be read. It may be damaged.');
  }
  if (entries.length > MAX_FILES) throw new Error(`The ZIP file has more than ${MAX_FILES} files.`);

  const files = new Map();
  let remaining = MAX_UNPACKED_BYTES;
  for (const entry of entries) {
    const name = entry.entryName.replace(/\\/g, '/').replace(/^(\.?\/)+/, '');
    if (name.startsWith('__MACOSX/')) continue;
    if (entry.header.flags & 1) throw new Error('Password-protected ZIP files are not supported.');

    let data = entry.getCompressedData();
    if (entry.header.method === 8) {
      try {
        // The size in the header can lie, so the limit is enforced while inflating.
        data = zlib.inflateRawSync(data, { maxOutputLength: Math.max(remaining, 1) });
      } catch (err) {
        if (err.code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(`The ZIP file unpacks to more than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB.`);
        }
        throw new Error(`"${name}" in the ZIP file could not be unpacked.`);
      }
    } else if (entry.header.method !== 0) {
      throw new Error(`"${name}" in the ZIP file uses an unsupported compression method.`);
    }
    remaining -= data.length;
    if (remaining < 0) throw new Error(`The ZIP file unpacks to more than ${MAX_UNPACKED_BYTES / 1024 / 1024} MB.`);
    files.set(name, data);
  }

  // Prefer index.html closest to the root, then any other HTML file closest to the root.
  const isIndex = (p) => /(^|\/)index\.html?$/i.test(p);
  const entry = [...files.keys()]
    .filter((p) => /\.html?$/i.test(p))
    .sort((a, b) => isIndex(b) - isIndex(a) || a.split('/').length - b.split('/').length || a.localeCompare(b))[0];
  if (!entry) throw new Error('No HTML file found in ZIP archive.');
  return { files, entry };
}

module.exports = { loadTemplate };

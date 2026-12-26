import { fold, unfold } from './html-tools.js';

// Above this the colouring would lag behind typing, so the code is shown plain.
const MAX_COLOURED = 120_000;

const HTML = /(?<comment><!--[\s\S]*?(?:-->|$)|<!doctype[^>]*>)|(?<tag><\/?[a-z][\w-]*|\/?>)|(?<string>"[^"<]*"|'[^'<]*')|(?<attr>[\w:@-]+(?==))/gi;
const CSS = /(?<comment>\/\*[\s\S]*?(?:\*\/|$))|(?<string>"[^"\n]*"|'[^'\n]*')|(?<tag>@[\w-]+)|(?<attr>--[\w-]+|[\w-]+(?=\s*:\s))|(?<number>#[0-9a-f]{3,8}\b|-?\b\d*\.?\d+(?:[a-z]+|%)?)/gi;
const JS = /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|(?<string>`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(?<tag>\b(?:const|let|var|function|return|if|else|for|while|of|in|new|class|extends|await|async|import|export|from|this|null|true|false|undefined|typeof|try|catch|throw|break|continue)\b)|(?<number>\b\d[\d_]*(?:\.\d+)?\b)/g;

/** Splits code into [className, text] pairs. */
function tokenize(code) {
  const tokens = [];
  const scan = (text, pattern) => {
    let end = 0;
    for (const match of text.matchAll(pattern)) {
      if (!match[0]) continue;
      const kind = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
      if (match.index > end) tokens.push(['', text.slice(end, match.index)]);
      tokens.push([kind, match[0]]);
      end = match.index + match[0].length;
    }
    if (end < text.length) tokens.push(['', text.slice(end)]);
  };
  let end = 0;
  for (const block of code.matchAll(/(<(style|script)\b[^>]*>)([\s\S]*?)(?=<\/\2>|$)/gi)) {
    scan(code.slice(end, block.index) + block[1], HTML);
    scan(block[3], block[2].toLowerCase() === 'style' ? CSS : JS);
    end = block.index + block[0].length;
  }
  scan(code.slice(end), HTML);
  return tokens;
}

function paint(target, code) {
  const lines = [document.createElement('div')];
  for (const [kind, text] of tokenize(code)) {
    text.split('\n').forEach((piece, i) => {
      if (i) lines.push(document.createElement('div'));
      if (!piece) return;
      const span = document.createElement('span');
      if (kind) span.className = `code-${kind}`;
      span.textContent = piece;
      lines.at(-1).append(span);
    });
  }
  for (const line of lines) if (!line.firstChild) line.append('\u200b');
  target.replaceChildren(...lines);
}

/**
 * A textarea with coloured code and line numbers behind it. Long embedded files are folded away.
 * `root` holds a <pre> and a <textarea>. onChange(html) runs on every edit made by the user.
 */
export class CodeEditor {
  #root; #code; #input;
  #folded = [];

  constructor(root, onChange) {
    this.#root = root;
    this.#code = root.querySelector('pre');
    this.#input = root.querySelector('textarea');
    this.#input.addEventListener('input', () => {
      this.#paint();
      onChange(this.value);
    });
    this.#input.addEventListener('keydown', (event) => this.#onKey(event));
  }

  get value() {
    return unfold(this.#input.value, this.#folded);
  }

  set value(html) {
    const { text, data } = fold(html);
    this.#folded = data;
    if (this.#input.value !== text) this.#input.value = text;
    this.#paint();
  }

  goToLine(line) {
    const text = this.#input.value;
    const start = text.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0);
    const end = text.indexOf('\n', start);
    this.#input.focus({ preventScroll: true });
    this.#input.setSelectionRange(start, end === -1 ? text.length : end);
    this.#code.children[line - 1]?.scrollIntoView({ block: 'center' });
  }

  #paint() {
    const code = this.#input.value;
    const plain = code.length > MAX_COLOURED;
    this.#root.classList.toggle('plain', plain);
    if (plain) this.#code.replaceChildren();
    else paint(this.#code, code);
    this.#root.style.setProperty('--digits', String(code.split('\n').length).length);
  }

  // Tab indents. Escape first, then Tab leaves the editor, so the keyboard is never trapped.
  #escaped = false;
  #onKey(event) {
    if (event.key === 'Tab' && !event.shiftKey && !this.#escaped && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      document.execCommand('insertText', false, '  '); // the only way that keeps undo working
    }
    this.#escaped = event.key === 'Escape';
  }
}

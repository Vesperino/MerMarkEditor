/**
 * Styles inside a rendered diagram.
 *
 * Mermaid returns an SVG whose `<style>` elements are meant to apply to that
 * diagram only. The SVG is put into the app page as it is, so this module
 * checks the styles once more, on what the browser will actually see:
 *
 *  - a rule is kept only when every selector starts at the diagram's own id,
 *    so nothing outside the diagram can be restyled;
 *  - nothing may fetch from outside: `@import`, `@font-face`, `@namespace`,
 *    `url()` that is not a `#fragment`, `image-set()` and similar functions;
 *  - everything that is not understood (unknown at-rules, nested rules) is
 *    removed instead of passed through.
 *
 * The CSS is tokenized the way the CSS Syntax specification describes
 * (comments removed, escapes decoded, `url(` recognized by its decoded name),
 * so spelling tricks such as `u\72l(`, `URL(` or `@\69mport` are seen for what
 * they are. The same code runs in the app and in the tests, it does not depend
 * on the browser's own CSS parser.
 */

type TokenType =
  | 'ws' | 'comment' | 'ident' | 'func' | 'at' | 'hash' | 'str' | 'badstr'
  | 'url' | 'badurl' | 'num' | 'delim' | '{' | '}' | '(' | ')' | '[' | ']' | ';' | ',' | 'other';

interface Token {
  type: TokenType;
  /** The source text of the token, as written. */
  text: string;
  /** Decoded name or content (identifiers, strings, urls, hashes, at-keywords). */
  value: string;
}

const MAX_NESTING = 8;

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isHex = (c: string | undefined) => c !== undefined && /^[0-9a-fA-F]$/.test(c);
const isNameStart = (c: string | undefined) =>
  c !== undefined && (/^[A-Za-z_]$/.test(c) || c.charCodeAt(0) >= 0x80);
const isNameChar = (c: string | undefined) => isNameStart(c) || isDigit(c) || c === '-';
const isSpace = (c: string | undefined) => c === ' ' || c === '\t' || c === '\n';

function normalize(css: string): string {
  return css.replace(/\r\n?|\f/g, '\n').replace(/\0/g, '\uFFFD');
}

function tokenize(source: string): Token[] {
  const s = source;
  const tokens: Token[] = [];
  let i = 0;

  const validEscape = (at: number) => s[at] === '\\' && at + 1 < s.length && s[at + 1] !== '\n';

  /** Reads the escape after a backslash at `at`; returns the character and the next index. */
  const readEscape = (at: number): [string, number] => {
    let p = at + 1;
    if (p >= s.length) return ['\uFFFD', p];
    if (isHex(s[p])) {
      let hex = '';
      while (hex.length < 6 && isHex(s[p])) hex += s[p++];
      if (isSpace(s[p])) p++;
      const cp = parseInt(hex, 16);
      const ok = cp !== 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
      return [ok ? String.fromCodePoint(cp) : '\uFFFD', p];
    }
    return [s[p], p + 1];
  };

  const startsIdent = (at: number): boolean => {
    const c = s[at];
    if (c === '-') {
      return isNameStart(s[at + 1]) || s[at + 1] === '-' || validEscape(at + 1);
    }
    if (isNameStart(c)) return true;
    return c === '\\' && validEscape(at);
  };

  const startsNumber = (at: number): boolean => {
    const c = s[at];
    if (c === '+' || c === '-') {
      return isDigit(s[at + 1]) || (s[at + 1] === '.' && isDigit(s[at + 2]));
    }
    if (c === '.') return isDigit(s[at + 1]);
    return isDigit(c);
  };

  const readName = (at: number): [string, number] => {
    let name = '';
    let p = at;
    for (;;) {
      if (isNameChar(s[p])) {
        name += s[p++];
      } else if (validEscape(p)) {
        const [ch, next] = readEscape(p);
        name += ch;
        p = next;
      } else {
        return [name, p];
      }
    }
  };

  const readNumber = (at: number): number => {
    let p = at;
    if (s[p] === '+' || s[p] === '-') p++;
    while (isDigit(s[p])) p++;
    if (s[p] === '.' && isDigit(s[p + 1])) {
      p++;
      while (isDigit(s[p])) p++;
    }
    if ((s[p] === 'e' || s[p] === 'E')
      && (isDigit(s[p + 1]) || ((s[p + 1] === '+' || s[p + 1] === '-') && isDigit(s[p + 2])))) {
      p += 2;
      while (isDigit(s[p])) p++;
    }
    if (startsIdent(p)) {
      p = readName(p)[1];
    } else if (s[p] === '%') {
      p++;
    }
    return p;
  };

  const readString = (at: number): Token => {
    const quote = s[at];
    let p = at + 1;
    let value = '';
    for (;;) {
      const c = s[p];
      if (c === undefined) return { type: 'badstr', text: s.slice(at, p), value };
      if (c === quote) return { type: 'str', text: s.slice(at, p + 1), value };
      if (c === '\n') return { type: 'badstr', text: s.slice(at, p), value };
      if (c === '\\') {
        if (p + 1 >= s.length) { p++; continue; }
        if (s[p + 1] === '\n') { p += 2; continue; }
        const [ch, next] = readEscape(p);
        value += ch;
        p = next;
        continue;
      }
      value += c;
      p++;
    }
  };

  /** After `url(` with no quote: reads an unquoted url or a bad url. */
  const readUrlRest = (start: number, at: number): Token => {
    let p = at;
    while (isSpace(s[p])) p++;
    let value = '';
    for (;;) {
      const c = s[p];
      if (c === undefined) return { type: 'url', text: s.slice(start, p), value };
      if (c === ')') return { type: 'url', text: s.slice(start, p + 1), value };
      if (isSpace(c)) {
        while (isSpace(s[p])) p++;
        if (s[p] === ')') return { type: 'url', text: s.slice(start, p + 1), value };
        if (s[p] === undefined) return { type: 'url', text: s.slice(start, p), value };
        return readBadUrlRemnants(start, p);
      }
      if (c === '"' || c === "'" || c === '(' || c.charCodeAt(0) < 0x20 && c !== '\t' || c === '\x7f') {
        return readBadUrlRemnants(start, p);
      }
      if (c === '\\') {
        if (!validEscape(p)) return readBadUrlRemnants(start, p);
        const [ch, next] = readEscape(p);
        value += ch;
        p = next;
        continue;
      }
      value += c;
      p++;
    }
  };

  const readBadUrlRemnants = (start: number, at: number): Token => {
    let p = at;
    for (;;) {
      const c = s[p];
      if (c === undefined) return { type: 'badurl', text: s.slice(start, p), value: '' };
      if (c === ')') return { type: 'badurl', text: s.slice(start, p + 1), value: '' };
      if (validEscape(p)) p = readEscape(p)[1];
      else p++;
    }
  };

  while (i < s.length) {
    const c = s[i];
    const start = i;

    if (isSpace(c)) {
      while (isSpace(s[i])) i++;
      tokens.push({ type: 'ws', text: s.slice(start, i), value: '' });
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end === -1 ? s.length : end + 2;
      // a comment that is never closed would swallow whatever is written after it: it is dropped
      tokens.push({ type: 'comment', text: end === -1 ? '' : s.slice(start, i), value: '' });
      continue;
    }
    if (c === '"' || c === "'") {
      const t = readString(i);
      i += t.text.length;
      // a closed string includes its closing quote; an unterminated one ends at the end
      tokens.push(t);
      continue;
    }
    if (c === '#') {
      if (isNameChar(s[i + 1]) || validEscape(i + 1)) {
        const [name, next] = readName(i + 1);
        i = next;
        tokens.push({ type: 'hash', text: s.slice(start, i), value: name });
      } else {
        i++;
        tokens.push({ type: 'delim', text: c, value: c });
      }
      continue;
    }
    if (c === '@') {
      if (startsIdent(i + 1)) {
        const [name, next] = readName(i + 1);
        i = next;
        tokens.push({ type: 'at', text: s.slice(start, i), value: name });
      } else {
        i++;
        tokens.push({ type: 'delim', text: c, value: c });
      }
      continue;
    }
    if (isDigit(c) || ((c === '+' || c === '-' || c === '.') && startsNumber(i))) {
      i = readNumber(i);
      tokens.push({ type: 'num', text: s.slice(start, i), value: '' });
      continue;
    }
    if (c === '-' && s[i + 1] === '-' && s[i + 2] === '>') {
      i += 3;
      tokens.push({ type: 'other', text: '-->', value: '' });
      continue;
    }
    if (c === '<' && s.startsWith('<!--', i)) {
      i += 4;
      tokens.push({ type: 'other', text: '<!--', value: '' });
      continue;
    }
    if (startsIdent(i)) {
      const [name, next] = readName(i);
      i = next;
      if (s[i] === '(') {
        if (name.toLowerCase() === 'url') {
          // `url(` followed by a quote is an ordinary function, otherwise a url token
          let p = i + 1;
          while (isSpace(s[p])) p++;
          if (s[p] === '"' || s[p] === "'") {
            i += 1;
            tokens.push({ type: 'func', text: s.slice(start, i), value: name });
          } else {
            const t = readUrlRest(start, i + 1);
            i = start + t.text.length;
            tokens.push(t);
          }
        } else {
          i += 1;
          tokens.push({ type: 'func', text: s.slice(start, i), value: name });
        }
      } else {
        tokens.push({ type: 'ident', text: s.slice(start, i), value: name });
      }
      continue;
    }
    i++;
    switch (c) {
      case '{': case '}': case '(': case ')': case '[': case ']': case ';': case ',':
        tokens.push({ type: c, text: c, value: c });
        break;
      default:
        tokens.push({ type: 'delim', text: c, value: c });
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// What may not appear in a value

/** Functions that can load something from outside, or that we cannot judge. */
const FORBIDDEN_FUNCTIONS = new Set([
  'image-set', '-webkit-image-set', 'image', 'cross-fade', '-webkit-cross-fade',
  'element', '-moz-element', 'paint', 'expression', 'attr',
]);

const isBlank = (t: Token) => t.type === 'ws' || t.type === 'comment';
const isOpener = (t: Token) => t.type === '{' || t.type === '(' || t.type === '[' || t.type === 'func';
const closerOf = (t: Token): TokenType => (t.type === '{' ? '}' : t.type === '[' ? ']' : ')');

/** Index of the token that closes the block opened at `open`; `end` when it is not closed. */
function matchEnd(tokens: Token[], open: number, end: number): number {
  const stack: TokenType[] = [closerOf(tokens[open])];
  for (let i = open + 1; i < end; i++) {
    const t = tokens[i];
    if (isOpener(t)) stack.push(closerOf(t));
    else if (t.type === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return end;
}

/** True when every bracket and parenthesis in [a, b) is closed, and none is closed twice. */
function isBalanced(tokens: Token[], a: number, b: number): boolean {
  const stack: TokenType[] = [];
  for (let i = a; i < b; i++) {
    const t = tokens[i];
    if (isOpener(t)) stack.push(closerOf(t));
    else if (t.type === ')' || t.type === ']' || t.type === '}') {
      if (stack.pop() !== t.type) return false;
    }
  }
  return stack.length === 0;
}

function nextSignificant(tokens: Token[], from: number, end: number): number {
  let i = from;
  while (i < end && isBlank(tokens[i])) i++;
  return i;
}

const inDiagram = (value: string) => value.trim().startsWith('#');

/** True when the tokens in [a, b) contain something that could reach outside the diagram. */
function reachesOutside(tokens: Token[], a: number, b: number): boolean {
  for (let i = a; i < b; i++) {
    const t = tokens[i];
    switch (t.type) {
      case 'url':
        if (!inDiagram(t.value)) return true;
        break;
      case 'badurl':
      case 'badstr':
        return true;
      case 'func': {
        const name = t.value.toLowerCase();
        if (FORBIDDEN_FUNCTIONS.has(name)) return true;
        if (name === 'url' || name === 'src') {
          const n = nextSignificant(tokens, i + 1, b);
          if (n >= b || tokens[n].type !== 'str' || !inDiagram(tokens[n].value)) return true;
        }
        break;
      }
      default:
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Selectors

/** Splits a rule prelude at top-level commas; returns the [start, end) of each part. */
function splitByComma(tokens: Token[], a: number, b: number): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let start = a;
  for (let i = a; i < b; i++) {
    const t = tokens[i];
    if (t.type === 'func' || t.type === '(' || t.type === '[') depth++;
    else if ((t.type === ')' || t.type === ']') && depth > 0) depth--;
    else if (t.type === ',' && depth === 0) {
      parts.push([start, i]);
      start = i + 1;
    }
  }
  parts.push([start, b]);
  return parts;
}

/**
 * A selector is scoped when it starts at the diagram's own id and does not turn
 * from that element to its siblings (`#id + x`, `#id ~ x`).
 */
function isScopedSelector(tokens: Token[], a: number, b: number, scopeId: string): boolean {
  const first = nextSignificant(tokens, a, b);
  if (!isBalanced(tokens, a, b)) return false;
  if (first >= b || tokens[first].type !== 'hash' || tokens[first].value !== scopeId) return false;
  let descendant = false;
  let depth = 0;
  for (let i = first + 1; i < b; i++) {
    const t = tokens[i];
    if (t.type === 'func' || t.type === '(' || t.type === '[') { depth++; continue; }
    if ((t.type === ')' || t.type === ']') && depth > 0) { depth--; continue; }
    if (depth > 0) continue;
    if (isBlank(t)) {
      const n = nextSignificant(tokens, i, b);
      i = n - 1; // the whole blank run is handled here; rescanning it is quadratic
      if (n < b) {
        const nt = tokens[n];
        if (nt.type === 'delim' && (nt.value === '+' || nt.value === '~')) {
          if (!descendant) return false;
        } else {
          descendant = true;
        }
      }
      continue;
    }
    if (t.type === 'delim') {
      if ((t.value === '+' || t.value === '~') && !descendant) return false;
      if (t.value === '>') descendant = true;
    }
  }
  return true;
}

const text = (tokens: Token[], a: number, b: number) =>
  tokens.slice(a, b).map((t) => t.text).join('');

function scopedSelectorList(tokens: Token[], a: number, b: number, scopeId: string): string | null {
  const kept = splitByComma(tokens, a, b)
    .filter(([from, to]) => isScopedSelector(tokens, from, to, scopeId))
    .map(([from, to]) => text(tokens, from, to));
  return kept.length > 0 ? kept.join(',') : null;
}

// ---------------------------------------------------------------------------
// Rules

function processDeclarations(tokens: Token[], a: number, b: number): string {
  let out = '';
  let start = a;
  let depth = 0;
  const flush = (end: number, withSemicolon: boolean) => {
    const first = nextSignificant(tokens, start, end);
    const significant = first < end;
    // a declaration is `name : value`; anything else (a nested at-rule, junk) is not kept
    const isDeclaration = significant && tokens[first].type === 'ident'
      && tokens[nextSignificant(tokens, first + 1, end)]?.text === ':';
    if (significant && !isDeclaration) return;
    if (!significant) out += text(tokens, start, end) + (withSemicolon ? ';' : '');
    else if (isBalanced(tokens, start, end) && !reachesOutside(tokens, start, end)) out += text(tokens, start, end) + (withSemicolon ? ';' : '');
  };
  for (let i = a; i < b; i++) {
    const t = tokens[i];
    if (t.type === 'func' || t.type === '(' || t.type === '[') depth++;
    else if ((t.type === ')' || t.type === ']') && depth > 0) depth--;
    else if (t.type === ';' && depth === 0) {
      flush(i, true);
      start = i + 1;
    }
  }
  flush(b, false);
  return out;
}

const KEYFRAMES = /^(-[a-z]+-)?keyframes$/i;

function processRules(
  tokens: Token[], a: number, b: number, scopeId: string, depth: number, keyframes = false,
): string {
  let out = '';
  let i = a;
  while (i < b) {
    const t = tokens[i];
    if (isBlank(t) || t.type === 'other') {
      out += t.text;
      i++;
      continue;
    }
    if (t.type === '}' || t.type === ';') {
      i++;
      continue;
    }

    // find where the prelude ends: at a top-level `;` or at the `{` of a block
    let j = i + 1;
    while (j < b && tokens[j].type !== ';' && tokens[j].type !== '{') {
      j = isOpener(tokens[j]) ? matchEnd(tokens, j, b) + 1 : j + 1;
    }
    if (j >= b || tokens[j].type === ';') {
      // a rule without a block (`@import ...;`, `@namespace ...;`, a stray prelude): dropped
      i = j + 1;
      continue;
    }
    const open = j;
    const close = matchEnd(tokens, open, b);
    const next = close + 1;

    if (t.type === 'at') {
      const name = t.value.toLowerCase();
      if (keyframes || reachesOutside(tokens, i, open)) { i = next; continue; }
      let inner: string | null = null;
      if ((name === 'media' || name === 'supports') && depth < MAX_NESTING) {
        inner = processRules(tokens, open + 1, close, scopeId, depth + 1);
      } else if (KEYFRAMES.test(name) && depth < MAX_NESTING) {
        inner = processRules(tokens, open + 1, close, scopeId, depth + 1, true);
      }
      if (inner !== null && inner.trim() !== '') out += text(tokens, i, open + 1) + inner + '}';
      i = next;
      continue;
    }

    // an ordinary rule; the steps of an animation (`from`, `50%`) have no selector to check
    const selector = keyframes
      ? text(tokens, i, open)
      : scopedSelectorList(tokens, i, open, scopeId);
    let nested = false;
    for (let k = open + 1; k < close; k++) {
      if (tokens[k].type === '{') { nested = true; break; }
    }
    if (selector !== null && !nested && !reachesOutside(tokens, i, open)) {
      const body = processDeclarations(tokens, open + 1, close);
      // a rule whose declarations were all removed is removed too
      const hadDeclarations = nextSignificant(tokens, open + 1, close) < close;
      if (!hadDeclarations || body.replace(/\/\*[\s\S]*?\*\//g, '').trim() !== '') {
        out += selector + '{' + body + '}';
      }
    }
    i = next;
  }
  return out;
}

/**
 * Returns the stylesheet text with everything removed that is not limited to
 * the diagram whose root element has the id `scopeId`.
 */
export function sanitizeDiagramStyleText(css: string, scopeId: string): string {
  const tokens = tokenize(normalize(css));
  return processRules(tokens, 0, tokens.length, scopeId, 0);
}

/** Same checks for the value of a `style="..."` attribute. */
export function sanitizeInlineStyle(style: string): string {
  const tokens = tokenize(normalize(style));
  if (tokens.some((t) => t.type === '{' || t.type === '}')) return '';
  return processDeclarations(tokens, 0, tokens.length);
}

/** True when the stylesheet text still contains anything that reaches outside. Used by tests. */
export function hasOutsideReference(css: string): boolean {
  const tokens = tokenize(normalize(css));
  return reachesOutside(tokens, 0, tokens.length)
    || tokens.some((t) => t.type === 'at' && ['import', 'namespace', 'font-face'].includes(t.value.toLowerCase()));
}

// ---------------------------------------------------------------------------
// The SVG

/**
 * Parses a rendered diagram in an inert template and checks every style in it.
 * Styles that need no change are left exactly as the browser parsed them.
 */
export function sanitizeDiagramSvg(svg: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = svg;
  const fragment = template.content;
  const scopeId = fragment.querySelector('svg')?.getAttribute('id') ?? '';

  fragment.querySelectorAll('style').forEach((el) => {
    const css = el.textContent ?? '';
    const clean = sanitizeDiagramStyleText(css, scopeId);
    if (clean !== css) el.textContent = clean;
  });
  fragment.querySelectorAll('[style]').forEach((el) => {
    const value = el.getAttribute('style') ?? '';
    const clean = sanitizeInlineStyle(value);
    if (clean !== value) el.setAttribute('style', clean);
  });
  return fragment;
}

/** Puts a rendered diagram into the page after its styles were checked. */
export function setDiagramSvg(container: Element, svg: string): void {
  container.replaceChildren(sanitizeDiagramSvg(svg));
}

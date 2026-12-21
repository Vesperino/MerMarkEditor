import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: vi.fn(), stat: vi.fn() }));

import { inlineMarkdownImages } from '../../utils/image-resolver';
import { setWebImagesEnabled, blockWebImagesInHtml } from '../../utils/web-images';
import { renderDeck, buildStandaloneHtml } from '../../composables/useMarpExport';
import { markdownToHtml } from '../../utils/markdown-converter';
import { sanitizeSafeHtml, decodeSafeHtmlSource } from '../../utils/safe-html';
import { serializeEditorContent } from '../../utils/documentSerializer';
import { buildPrintDocument, PDF_SETTINGS_DEFAULTS } from '../../composables/usePdfExport';

const IMG = 'https://example.test/y.png';
const RAW = 'http://example.test/raw.png';

// Raw tags whose attributes hold a complete Markdown image (or a reference to one).
const CASES: Array<[string, string]> = [
  ['alt before src', `<img alt="![y](${IMG})" src="${RAW}">`],
  ['alt after src', `<img src="${RAW}" alt="![y](${IMG})">`],
  ['single quotes', `<img alt='![y](${IMG})' src='${RAW}'>`],
  ['markdown image in title', `<img title="![y](${IMG})" src="${RAW}">`],
  ['two tags on one line', `<img alt="![a](${IMG})" src="${RAW}"> <img alt="![b](${IMG})" src="${RAW}">`],
  ['reference-style image', `<img alt="![y][r]" src="${RAW}">\n\n[r]: ${IMG}`],
  ['angle-bracket destination', `<img alt="![y](<${IMG}>)" src="${RAW}">`],
  ['unclosed Markdown image in alt, src after', `<img alt="![y](${IMG}" src="${RAW}">`],
  ['unclosed Markdown image in alt, src before', `<img src="${RAW}" alt="![y](${IMG}">`],
  ['unclosed Markdown image in title', `<img title="![y](${IMG}" src="${RAW}">`],
  ['unclosed Markdown image in single quotes', `<img alt='![y](${IMG}' src='${RAW}'>`],
  ['two tags with unclosed images', `<img alt="![a](${IMG}" src="${RAW}"> <img alt="![b](${IMG}" src="${RAW}">`],
  ['unclosed image then closing quote and srcset', `<img alt="![y](${IMG}" srcset="${RAW} 2x" src="${RAW}">`],
  ['srcset next to the image', `<img alt="![y](${IMG})" srcset="${RAW} 2x" src="${RAW}">`],
  ['source in a picture', `<picture><source srcset="${RAW}" alt="![y](${IMG})"><img alt="![y](${IMG})" src="${RAW}"></picture>`],
];

const WEB = /^\s*(?:https?:)?\/\/|^\s*https?:/i;
const CSS_WEB = /@import\s*(?:url\()?\s*['"]?(?:https?:)?\/\/|url\(\s*['"]?(?:https?:)?\/\//gi;

/** Every address a rendered document would load: src, srcset, poster, style attributes and stylesheet text. */
function webReferences(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found: string[] = [];
  doc.querySelectorAll('*').forEach(el => {
    for (const name of ['src', 'poster']) {
      const v = el.getAttribute(name);
      if (v && WEB.test(v)) found.push(`${el.tagName.toLowerCase()}[${name}]=${v}`);
    }
    const srcset = el.getAttribute('srcset');
    if (srcset) for (const c of srcset.split(',')) if (WEB.test(c.trim().split(/\s+/)[0])) found.push(`${el.tagName.toLowerCase()}[srcset]=${c.trim()}`);
    const style = el.getAttribute('style');
    if (style && (style.match(CSS_WEB) ?? []).length > 0) found.push(`${el.tagName.toLowerCase()}[style]=${style}`);
  });
  return found;
}

/** Web references that come from the stylesheet text itself, not from the document. */
const stylesheetReferences = (html: string): string[] =>
  Array.from(new DOMParser().parseFromString(html, 'text/html').querySelectorAll('style'))
    .flatMap(s => s.textContent?.match(CSS_WEB) ?? []);

/** The editor's document html: raw HTML blocks are shown through the safe-html sanitizer, as the editor does. */
function editorHtml(markdown: string): string {
  const host = document.createElement('div');
  host.innerHTML = markdownToHtml(markdown);
  host.querySelectorAll('[data-safe-html-block]').forEach(block => {
    const shown = document.createElement('div');
    shown.className = 'safe-html-block';
    shown.innerHTML = sanitizeSafeHtml(decodeSafeHtmlSource(block.getAttribute('data-safe-html-block') ?? ''));
    block.replaceWith(shown);
  });
  return host.innerHTML;
}

describe.each(CASES)('web images off: raw image whose attribute holds a Markdown image (%s)', (_name, tag) => {
  const deck = `# Slide\n\n${tag}\n`;
  const baselineCss = stylesheetReferences(buildStandaloneHtml(renderDeck('# Slide\n')));

  beforeEach(() => setWebImagesEnabled(false));

  it('Marp Present (standalone html with raw HTML allowed): nothing references a web address', async () => {
    const markdown = await inlineMarkdownImages(deck);
    const rendered = renderDeck(markdown);
    const page = buildStandaloneHtml({ ...rendered, html: blockWebImagesInHtml(rendered.html) });
    expect(webReferences(page)).toEqual([]);
    expect(stylesheetReferences(page)).toEqual(baselineCss);
  });

  it('Marp export that keeps the original addresses: markdown is byte-identical', async () => {
    expect(await inlineMarkdownImages(deck, undefined, { keepWebImages: true })).toBe(deck);
  });

  it('document preview and editor html: nothing references a web address', () => {
    expect(webReferences(markdownToHtml(deck))).toEqual([]);
    expect(webReferences(editorHtml(deck))).toEqual([]);
  });

  it('print / PDF document: nothing references a web address', () => {
    const host = document.createElement('div');
    host.innerHTML = editorHtml(deck);
    const page = buildPrintDocument(serializeEditorContent(host), PDF_SETTINGS_DEFAULTS, '');
    expect(webReferences(page)).toEqual([]);
    expect(stylesheetReferences(page)).toEqual(stylesheetReferences(buildPrintDocument('', PDF_SETTINGS_DEFAULTS, '')));
  });
});

describe('web images off: the blocked tag is still drawn as a placeholder', () => {
  beforeEach(() => setWebImagesEnabled(false));

  it('Present and the editor keep the original address in data-original-src', async () => {
    const deck = `# Slide\n\n${CASES[0][1]}\n`;
    const rendered = renderDeck(await inlineMarkdownImages(deck));
    for (const html of [blockWebImagesInHtml(rendered.html), editorHtml(deck)]) {
      const img = new DOMParser().parseFromString(html, 'text/html').querySelector('img[data-original-src]');
      expect(img?.getAttribute('data-original-src')).toBe(RAW);
      expect(img?.getAttribute('src')).toMatch(/^data:image\//);
    }
  });
});

/** Generated spellings: attribute order, quoting, closed/unclosed Markdown images in a value, one or two tags. */
function generatedTags(): string[] {
  const values = [`![y](${IMG})`, `![y](${IMG}`, `![y][r]`, `![](${IMG} "t")`, `![y](<${IMG}>)`, `x`];
  const quotes = ['"', "'"];
  const orders: string[][] = [['src', 'alt'], ['alt', 'src'], ['src', 'alt', 'title'], ['title', 'alt', 'src'], ['alt', 'title', 'src', 'srcset']];
  const seps = [' ', '\n', '  '];
  const out: string[] = [];
  for (const order of orders) for (const value of values) for (const q of quotes) for (const sep of seps) {
    const attrs = order.map(name => {
      if (name === 'src') return `src=${q}${RAW}${q}`;
      if (name === 'srcset') return `srcset=${q}${RAW} 2x${q}`;
      return `${name}=${q}${value}${q}`;
    });
    const tag = `<img${sep}${attrs.join(sep)}>`;
    out.push(tag, `${tag} ${tag}`);
  }
  return out;
}

describe('web images off: generated attribute spellings reach no element with a web address', () => {
  beforeEach(() => setWebImagesEnabled(false));
  const tags = generatedTags();

  it('Marp Present, editor html and print document', async () => {
    const leaks: string[] = [];
    for (const tag of tags) {
      const deck = `# Slide\n\n${tag}\n\n[r]: ${IMG}\n`;
      const rendered = renderDeck(await inlineMarkdownImages(deck));
      const present = buildStandaloneHtml({ ...rendered, html: blockWebImagesInHtml(rendered.html) });
      const host = document.createElement('div');
      host.innerHTML = editorHtml(deck);
      const print = buildPrintDocument(serializeEditorContent(host), PDF_SETTINGS_DEFAULTS, '');
      for (const [path, page] of [['present', present], ['editor', host.innerHTML], ['print', print]] as const) {
        const refs = webReferences(page);
        if (refs.length > 0) leaks.push(`${path}: ${JSON.stringify(tag)} -> ${refs.join(' | ')}`);
      }
    }
    expect(tags.length).toBeGreaterThan(300);
    expect(leaks).toEqual([]);
  }, 120_000);
});

describe('web images on: the same input keeps its addresses', () => {
  beforeEach(() => setWebImagesEnabled(true));

  it('Marp Present and the document preview do not rewrite the raw image', async () => {
    const deck = `# Slide\n\n${CASES[0][1]}\n`;
    expect(await inlineMarkdownImages(deck)).toBe(deck);
    const rendered = renderDeck(deck);
    expect(webReferences(blockWebImagesInHtml(rendered.html))).toContain(`img[src]=${RAW}`);
    expect(webReferences(editorHtml(deck))).toContain(`img[src]=${RAW}`);
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { nextTick } from 'vue';

vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: vi.fn(),
  stat: vi.fn(),
}));

import { markdownToHtml, htmlToMarkdown } from '../../utils/markdown-converter';
import { sanitizeSafeHtml } from '../../utils/safe-html';
import { inlineMarkdownImages } from '../../utils/image-resolver';
import { setWebImagesEnabled, blockWebImagesInHtml, webImagePlaceholderSrc } from '../../utils/web-images';
import { useSettings } from '../../composables/useSettings';

const URL1 = 'https://example.test/a/b.png?x=1&y=2';

const srcsOf = (html: string): string[] =>
  Array.from(new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img'))
    .map((i) => i.getAttribute('src') ?? '');

describe('web images switched on (default)', () => {
  beforeEach(() => setWebImagesEnabled(true));

  it('keeps http/https image sources', () => {
    const html = markdownToHtml(`![pic](${URL1})`);
    expect(srcsOf(html)).toEqual([URL1]);
  });
});

describe('web images switched off', () => {
  beforeEach(() => setWebImagesEnabled(false));
  afterEach(() => setWebImagesEnabled(true));

  it('does not leave an http/https src in the rendered markdown', () => {
    const html = markdownToHtml(`![pic](${URL1})\n\n![b](http://example.test/c.gif)`);
    for (const src of srcsOf(html)) expect(src).toMatch(/^data:image\/svg\+xml/);
    expect(html).not.toMatch(/\ssrc=["']https?:/i);
  });

  it('shows the address in the placeholder', () => {
    const uri = webImagePlaceholderSrc(URL1);
    const svg = decodeURIComponent(uri.split(',')[1]);
    expect(svg).toContain('https://example.test/a/b.png?x=1&amp;y=2');
  });

  it('escapes markup in the address', () => {
    const svg = decodeURIComponent(webImagePlaceholderSrc('https://e.test/<script>"x').split(',')[1]);
    expect(svg).not.toContain('<script>');
  });

  it('keeps the original address so the saved markdown is unchanged', () => {
    const md = `![pic](${URL1})`;
    const html = markdownToHtml(md);
    expect(html).toContain('data-original-src');
    expect(htmlToMarkdown(html).trim()).toBe(md);
  });

  it('leaves local and data images alone', () => {
    const html = markdownToHtml('![a](./local.png)\n\n![b](data:image/png;base64,AAAA)');
    expect(srcsOf(html)).toEqual(['./local.png', 'data:image/png;base64,AAAA']);
  });

  it('covers HTML img blocks', () => {
    const html = markdownToHtml(`<p align="center"><img src="${URL1}" width="100"></p>`);
    expect(html).not.toMatch(/\ssrc=["']https?:/i);
    expect(sanitizeSafeHtml(`<img src="${URL1}">`)).not.toMatch(/\ssrc=["']https?:/i);
    expect(sanitizeSafeHtml(`<img src="${URL1}">`)).toContain(`data-original-src="${URL1.replace(/&/g, '&amp;')}"`);
  });

  it('covers the Marp preview markdown', async () => {
    const out = await inlineMarkdownImages(`# s\n\n![x](${URL1})\n`, undefined);
    expect(out).not.toContain('https://example.test');
    expect(out).toContain('data:image/png;base64,');
  });

  it('is idempotent', () => {
    const once = blockWebImagesInHtml(`<img src="${URL1}">`);
    expect(blockWebImagesInHtml(once)).toBe(once);
  });
});

describe('web images setting', () => {
  beforeEach(() => {
    const store: Record<string, string> = {};
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store[k] ?? null,
        setItem: (k: string, v: string) => { store[k] = v; },
      },
    });
  });
  afterEach(() => setWebImagesEnabled(true));

  it('is on by default and the setter drives the policy', async () => {
    const { settings, setLoadWebImages } = useSettings();
    expect(settings.value.loadWebImages).toBe(true);
    setLoadWebImages(false);
    await nextTick();
    expect(srcsOf(markdownToHtml(`![p](${URL1})`))[0]).toMatch(/^data:image\/svg\+xml/);
    setLoadWebImages(true);
    await nextTick();
    expect(srcsOf(markdownToHtml(`![p](${URL1})`))).toEqual([URL1]);
  });
});

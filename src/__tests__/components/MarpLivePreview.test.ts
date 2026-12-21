import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';

vi.mock('@tauri-apps/plugin-fs', () => ({ readFile: vi.fn(), stat: vi.fn() }));

import MarpLivePreview from '../../components/MarpLivePreview.vue';
import { inlineMarkdownImages } from '../../utils/image-resolver';
import { Marp } from '@marp-team/marp-core';
import { renderDeck } from '../../composables/useMarpExport';
import { setWebImagesEnabled, blockWebImagesInHtml, blockedImagesAsMarkdown, WEB_IMAGE_MARKDOWN_PLACEHOLDER } from '../../utils/web-images';

const DECK = '# Slide\n\n<img src="http://example.test/raw.png" alt="raw pic">\n\n![](http://example.test/md.png)\n';

const shadowOf = (markdown: string): ShadowRoot => {
  const wrapper = mount(MarpLivePreview, { props: { markdown }, attachTo: document.body });
  return (wrapper.element as HTMLElement).shadowRoot as ShadowRoot;
};

describe('Marp live preview with web images switched off', () => {
  beforeEach(() => setWebImagesEnabled(false));

  it('shows the placeholder frame for a raw <img> and no raw markup', async () => {
    const markdown = await inlineMarkdownImages(DECK);
    const shadow = shadowOf(markdown);
    const imgs = Array.from(shadow.querySelectorAll('img'));

    expect(imgs).toHaveLength(2);
    for (const img of imgs) expect(img.getAttribute('src')).toBe(WEB_IMAGE_MARKDOWN_PLACEHOLDER);
    const slideText = Array.from(shadow.querySelectorAll('section')).map(s => s.textContent).join('\n');
    expect(slideText).not.toContain('<img');
    expect(slideText).not.toContain('data:image');
    expect(slideText).not.toContain('example.test');
  });

  it('never leaves a web address in the rendered preview', async () => {
    const shadow = shadowOf(await inlineMarkdownImages(DECK));
    const refs = Array.from(shadow.querySelectorAll('[src], [href], [srcset], [data-original-src]'))
      .flatMap(el => ['src', 'href', 'srcset', 'data-original-src'].map(a => el.getAttribute(a) ?? ''))
      .filter(v => /^\s*https?:/i.test(v));
    expect(refs).toEqual([]);
  });

  it.each([
    ['single quotes', "<img src='http://example.test/a.png'>"],
    ['upper case', '<IMG SRC="HTTP://example.test/a.png">'],
    ['unquoted', '<img src=http://example.test/a.png>'],
    ['character reference', '<img src="http&#58;//example.test/a.png">'],
    ['protocol relative', '<img src="//example.test/a.png">'],
  ])('keeps a raw <img> blocked and drawn as a frame (%s)', async (_name, tag) => {
    const shadow = shadowOf(await inlineMarkdownImages(`# S\n\n${tag}\n`));
    const imgs = Array.from(shadow.querySelectorAll('img'));
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe(WEB_IMAGE_MARKDOWN_PLACEHOLDER);
    expect(Array.from(shadow.querySelectorAll('section')).map(s => s.textContent).join('')).not.toContain('<');
  });

  it.each([
    ['closing bracket', 'a]b'],
    ['opening bracket', 'a[b'],
    ['backslash', 'a\\b'],
    ['backslash before a bracket', 'a\\]b'],
    ['newline', 'a\nb'],
    ['numeric reference to a bracket', 'a&#93;(https://example.test/x.png)'],
    ['named reference to a bracket', 'a&rsqb;(https://example.test/x.png)'],
    ['named reference to a backslash', 'a&bsol;]b'],
    ['fragment closing the image early', 'bg](https://example.test/x.png'],
  ])('keeps a web address out of the preview when the alt text has %s', async (_name, alt) => {
    const markdown = await inlineMarkdownImages(`# S\n\n<img src="http://example.test/raw.png" alt="${alt}">\n`);
    const shadow = shadowOf(markdown);
    const body = shadow.querySelector('.deck') as HTMLElement;
    // An alt text that starts with "bg" makes Marp draw the image as a slide
    // background, so the frame is either an <img> or a background-image style.
    const frames = Array.from(body.querySelectorAll('*')).filter(el =>
      (el.tagName === 'IMG' && el.getAttribute('src') === WEB_IMAGE_MARKDOWN_PLACEHOLDER)
      || (el.getAttribute('style') ?? '').includes(WEB_IMAGE_MARKDOWN_PLACEHOLDER));
    expect(frames).toHaveLength(1);
    expect(body.querySelectorAll('img[src]:not([src^="data:image/png"])')).toHaveLength(0);

    const refs = Array.from(body.querySelectorAll('*')).flatMap(el =>
      ['src', 'srcset', 'poster', 'style', 'data-original-src'].map(a => el.getAttribute(a) ?? ''));
    expect(refs.filter(v => /https?:|\/\/example\.test/i.test(v))).toEqual([]);
    // The alt text itself may stay visible as a caption (even as a plain link); nothing is loaded from it.
  });

  it('loads nothing when the alt text carries a complete Markdown image', async () => {
    const alt = 'x](https://example.test/x.png) ![y](https://example.test/y.png';
    const shadow = shadowOf(await inlineMarkdownImages(`# S\n\n<img src="http://example.test/raw.png" alt="${alt}">\n`));
    const body = shadow.querySelector('.deck') as HTMLElement;
    const refs = Array.from(body.querySelectorAll('*')).flatMap(el =>
      ['src', 'srcset', 'poster', 'style'].map(a => el.getAttribute(a) ?? ''));
    expect(refs.filter(v => /https?:|\/\/example\.test/i.test(v))).toEqual([]);
  });
});

describe('the same deck with web images switched on or exported', () => {
  it('leaves the markdown of a deck untouched when the setting is on', async () => {
    setWebImagesEnabled(true);
    expect(await inlineMarkdownImages(DECK)).toBe(DECK);
    expect(blockedImagesAsMarkdown(DECK)).toBe(DECK);
  });

  it('keeps the original addresses in a file the user exports', async () => {
    setWebImagesEnabled(false);
    const exported = await inlineMarkdownImages(DECK, undefined, { keepWebImages: true });
    expect(exported).toBe(DECK);
  });

  it('keeps a raw <img> as a tag with the placeholder for Present (raw HTML allowed)', async () => {
    setWebImagesEnabled(false);
    const { html } = renderDeck(await inlineMarkdownImages(DECK), new Marp({ html: true }));
    const doc = new DOMParser().parseFromString(blockWebImagesInHtml(html), 'text/html');
    const raw = doc.querySelector('img[alt="raw pic"]');
    expect(raw?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(raw?.getAttribute('data-original-src')).toBe('http://example.test/raw.png');
  });
});

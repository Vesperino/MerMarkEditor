import { describe, it, expect, afterEach, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import MarpLivePreview from '../../components/MarpLivePreview.vue';
import MarpPreviewDialog from '../../components/MarpPreviewDialog.vue';
import { setWebImagesEnabled } from '../../utils/web-images';
import { buildStandaloneHtml, renderDeck } from '../../composables/useMarpExport';

const DECK = '---\nmarp: true\nmath: katex\n---\n\n$x^2$\n\n![pic](https://example.com/a.png)\n\n---\n\nsecond\n';

afterEach(() => setWebImagesEnabled(true));

describe('marp previews apply the font bundle and the image setting together', () => {
  it('live preview: fonts are inline and a web image is replaced while the setting is off', () => {
    setWebImagesEnabled(false);
    const wrapper = mount(MarpLivePreview, { props: { markdown: DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    const html = root.innerHTML;
    expect(html).not.toMatch(/url\(\s*["']?https?:/);
    expect(html).toContain('data:font/woff2;base64,');
    const img = root.querySelector('img')!;
    expect(img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(img.getAttribute('data-original-src')).toBe('https://example.com/a.png');
    wrapper.unmount();
  });

  it('live preview: with the setting on the image address is kept and fonts are still inline', () => {
    setWebImagesEnabled(true);
    const wrapper = mount(MarpLivePreview, { props: { markdown: DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    expect(root.querySelector('img')!.getAttribute('src')).toBe('https://example.com/a.png');
    expect(root.innerHTML).not.toMatch(/url\(\s*["']?https?:/);
    wrapper.unmount();
  });

  it('present dialog: the frame document has inline fonts and the image follows the setting', () => {
    setWebImagesEnabled(false);
    const off = mount(MarpPreviewDialog, { props: { markdown: DECK, title: 'deck' }, attachTo: document.body });
    const srcdocOff = off.find('iframe').attributes('srcdoc')!;
    expect(srcdocOff).toContain('data:font/woff2;base64,');
    expect(srcdocOff).not.toMatch(/url\(\s*["']?https?:/);
    expect(srcdocOff).not.toMatch(/\ssrc="https:\/\/example\.com\/a\.png"/);
    expect(srcdocOff).toContain('data-original-src="https://example.com/a.png"');
    off.unmount();

    setWebImagesEnabled(true);
    const on = mount(MarpPreviewDialog, { props: { markdown: DECK, title: 'deck' }, attachTo: document.body });
    const srcdocOn = on.find('iframe').attributes('srcdoc')!;
    expect(srcdocOn).toMatch(/\ssrc="https:\/\/example\.com\/a\.png"/);
    expect(srcdocOn).toContain('data:font/woff2;base64,');
    on.unmount();
  });
});

describe('present dialog draws mermaid blocks', () => {
  it('replaces the code block by a static svg once drawn, and keeps the frame sandbox', async () => {
    const mermaid = (await import('mermaid')).default;
    const spy = vi.spyOn(mermaid, 'render').mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>`,
      bindFunctions: undefined,
    }) as never);
    const wrapper = mount(MarpPreviewDialog, { props: { markdown: '# t\n\n```mermaid\ngraph TD\nA-->B\n```\n', title: 'deck' }, attachTo: document.body });
    await vi.waitFor(() => expect(wrapper.find('iframe').attributes('srcdoc')).toContain('<div class="mermaid-diagram"><svg'));
    expect(wrapper.find('iframe').attributes('srcdoc')).not.toContain('language-mermaid');
    expect(wrapper.find('iframe').attributes('sandbox')).toBe('allow-same-origin');
    spy.mockRestore();
    wrapper.unmount();
  }, 60000);
});

const FRAME_SELECTOR = 'iframe,frame,frameset,object,embed,applet,portal,fencedframe';
const FRAMES_DECK = [
  '---', 'marp: true', '---', '',
  '# Deck', '',
  '<iframe src="https://example.com/a.html" width="50" height="30"></iframe>', '',
  '<iframe src="http://example.com/a.html"></iframe>', '',
  '<iframe src="//example.com/a.html"></iframe>', '',
  '<iframe srcdoc="<p>inline</p>"></iframe>', '',
  '<object data="https://example.com/o.pdf"></object>', '',
  '<embed src="https://example.com/e.pdf">', '',
  '---', '',
  'second slide', '',
].join('\n');

describe('embedded frames in a deck', () => {
  it('present dialog: the frame document has no frame, object or embed element', () => {
    const wrapper = mount(MarpPreviewDialog, { props: { markdown: FRAMES_DECK, title: 'deck' }, attachTo: document.body });
    const srcdoc = wrapper.find('iframe').attributes('srcdoc')!;
    const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
    expect(doc.querySelectorAll(FRAME_SELECTOR).length).toBe(0);
    expect(srcdoc).not.toMatch(/example\.com/);
    expect(doc.body.textContent).toContain('second slide');
    expect(doc.querySelectorAll('svg[data-marpit-svg]').length).toBe(2);
    expect(wrapper.find('iframe').attributes('sandbox')).toBe('allow-same-origin');
    wrapper.unmount();
  });

  it('live preview: no frame, object or embed element reaches the page', () => {
    const wrapper = mount(MarpLivePreview, { props: { markdown: FRAMES_DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    expect(root.querySelectorAll(FRAME_SELECTOR).length).toBe(0);
    expect(root.textContent).toContain('second slide');
    wrapper.unmount();
  });

  it('the exported html keeps the deck as written', () => {
    const html = buildStandaloneHtml(renderDeck(FRAMES_DECK), 'deck');
    expect(html).toContain('<iframe src="https://example.com/a.html"');
    expect(html).toContain('<object data="https://example.com/o.pdf">');
    expect(html).toContain('<embed src="https://example.com/e.pdf"');
  });
});

describe('link elements in a deck', () => {
  const LINK_DECK = [
    '---', 'marp: true', 'math: katex', '---', '',
    '# first slide', '',
    '<link rel="prefetch" href="https://example.com/pf">',
    '<link rel="prerender" href="https://example.com/pr">',
    '<link rel="preconnect" href="https://example.com">',
    '<link rel="stylesheet" href="https://example.com/s.css">', '',
    '---', '',
    '# second slide', '',
    '$x^2$', '',
    '[a plain link](https://example.com/page)', '',
  ].join('\n');

  it('present dialog: the frame document has no link element, the slides are all there', () => {
    const wrapper = mount(MarpPreviewDialog, { props: { markdown: LINK_DECK, title: 'deck' }, attachTo: document.body });
    const srcdoc = wrapper.find('iframe').attributes('srcdoc')!;
    const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
    expect(doc.querySelectorAll('link').length).toBe(0);
    expect(srcdoc).not.toMatch(/example\.com\/(?:pf|pr|s\.css)/);
    expect(doc.querySelectorAll('svg[data-marpit-svg]').length).toBe(2);
    expect(doc.body.textContent).toContain('second slide');
    expect(doc.querySelector('a[href="https://example.com/page"]')).not.toBeNull();
    wrapper.unmount();
  });

  it('live preview: no link element reaches the page', () => {
    const wrapper = mount(MarpLivePreview, { props: { markdown: LINK_DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    expect(root.querySelectorAll('link').length).toBe(0);
    expect(root.textContent).toContain('second slide');
    wrapper.unmount();
  });

  it('the exported html keeps the deck as written', () => {
    const html = buildStandaloneHtml(renderDeck(LINK_DECK), 'deck');
    expect(html).toContain('<link rel="prefetch" href="https://example.com/pf"');
  });

  it('a deck without link elements has none in the rendered markup, the style or the template', () => {
    const plain = '---\nmarp: true\nmath: katex\n---\n\n# a\n\n$x^2$\n\n---\n\n# b\n\n:smile: ![w:50](a.png)\n';
    expect(buildStandaloneHtml(renderDeck(plain), 'deck')).not.toMatch(/<link\b/i);
  });
});

describe('template and noscript content in a deck', () => {
  const ODD_DECK = [
    '---', 'marp: true', '---', '',
    '# first slide', '',
    '<svg viewBox="0 0 10 10"><template><p>inside</p></template></svg>', '',
    '<iframe src="https://example.com/a.html"></iframe>', '',
    '<noscript><p title="</noscript><iframe src=https://example.com/n>"></noscript>', '',
    '---', '',
    '# second slide', '',
  ].join('\n');

  it('present dialog: opens for a deck with a template inside an svg, and holds nothing from outside', () => {
    const wrapper = mount(MarpPreviewDialog, { props: { markdown: ODD_DECK, title: 'deck' }, attachTo: document.body });
    const srcdoc = wrapper.find('iframe').attributes('srcdoc')!;
    // The text of an attribute may still hold the address; no element may.
    const doc = new DOMParser().parseFromString(srcdoc, 'text/html');
    expect(doc.querySelectorAll('iframe,frame,object,embed,link,noscript').length).toBe(0);
    expect(doc.querySelectorAll('svg[data-marpit-svg]').length).toBe(2);
    const holder = document.createElement('div');
    holder.innerHTML = doc.body.innerHTML;
    expect(holder.querySelectorAll('iframe,frame,object,embed,link,noscript').length).toBe(0);
    wrapper.unmount();
  });

  it('live preview: opens as well', () => {
    const wrapper = mount(MarpLivePreview, { props: { markdown: ODD_DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    expect(root.querySelectorAll('iframe,link,noscript').length).toBe(0);
    expect(root.textContent).toContain('second slide');
    wrapper.unmount();
  });

  it('the exported html keeps the noscript element as written', () => {
    expect(buildStandaloneHtml(renderDeck(ODD_DECK), 'deck')).toContain('<noscript>');
  });

  it('a deck without such elements has no noscript in the rendered markup', () => {
    const plain = '---\nmarp: true\nmath: katex\n---\n\n# a\n\n$x^2$\n\n---\n\n# b\n\n:smile: ![w:50](a.png)\n\n```js\nconsole.log(1)\n```\n';
    expect(buildStandaloneHtml(renderDeck(plain), 'deck')).not.toMatch(/<noscript\b/i);
  });
});

describe('tag names written as text in a deck', () => {
  const TEXT_DECK = '---\nmarp: true\n---\n\n# first slide\n\nuse &lt;iframe&gt; and &lt;link&gt; tags\n\nand `<iframe src="x">` in code\n\n---\n\n# second slide\n';

  it('present dialog: the words stay on the slide as text', () => {
    const wrapper = mount(MarpPreviewDialog, { props: { markdown: TEXT_DECK, title: 'deck' }, attachTo: document.body });
    const doc = new DOMParser().parseFromString(wrapper.find('iframe').attributes('srcdoc')!, 'text/html');
    expect(doc.body.textContent).toContain('use <iframe> and <link> tags');
    expect(doc.body.textContent).toContain('<iframe src="x">');
    expect(doc.body.textContent).toContain('second slide');
    expect(doc.querySelectorAll('iframe,link').length).toBe(0);
    wrapper.unmount();
  });

  it('live preview: the same', () => {
    const wrapper = mount(MarpLivePreview, { props: { markdown: TEXT_DECK }, attachTo: document.body });
    const root = (wrapper.element as HTMLElement).shadowRoot!;
    expect(root.textContent).toContain('use <iframe> and <link> tags');
    expect(root.textContent).toContain('<iframe src="x">');
    wrapper.unmount();
  });
});

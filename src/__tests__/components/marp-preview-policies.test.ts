import { describe, it, expect, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import MarpLivePreview from '../../components/MarpLivePreview.vue';
import MarpPreviewDialog from '../../components/MarpPreviewDialog.vue';
import { setWebImagesEnabled } from '../../utils/web-images';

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

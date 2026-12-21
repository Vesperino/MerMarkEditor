import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Marp } from '@marp-team/marp-core';
import {
  isWebImageUrl, blockWebImagesInHtml, blockWebImagesInMarkdown, setWebImagesEnabled,
  enforceWebImagePolicy, decodeCharacterReferences, WEB_IMAGE_POLICY,
} from '../../utils/web-images';

describe('isWebImageUrl', () => {
  const web = [
    'http://h.test/a.png', 'https://h.test/a.png', 'HTTPS://h.test/a.png', '  https://h.test/a.png',
    '//h.test/a.png', '\\\\h.test\\a.png', '/\\h.test/a.png', 'https:/h.test/a.png', 'https:h.test/a.png',
    'ht\ttps://h.test/a.png', 'https\n://h.test/a.png', '\u0001https://h.test/a.png', 'h\rttps://h.test/a.png',
    'ftp://h.test/a.png', 'gopher://h.test/a', 'file://h.test/share/a.png', 'weird+scheme://h.test/a.png',
  ];
  const local = [
    '', 'a.png', './a.png', '../img/a.png', '/abs/a.png', 'C:\\img\\a.png', 'C:/img/a.png',
    'data:image/png;base64,AAAA', 'DATA:image/png;base64,AAAA', 'blob:http://localhost/1234', 'file:///C:/a.png',
    'file://localhost/C:/a.png', 'https%3A//h.test/a.png', 'images/https://x.png',
  ];
  it.each(web)('treats %j as a web address', (v) => expect(isWebImageUrl(v)).toBe(true));
  it.each(local)('treats %j as local', (v) => expect(isWebImageUrl(v)).toBe(false));
  it('handles null and undefined', () => {
    expect(isWebImageUrl(null)).toBe(false);
    expect(isWebImageUrl(undefined)).toBe(false);
  });
});

describe('decodeCharacterReferences', () => {
  it('decodes numeric, hex and named references', () => {
    expect(decodeCharacterReferences('&#104;ttps&colon;//h&#x2E;test/&Tab;')).toBe('https://h.test/\t');
  });
});

describe('policy while web images are off', () => {
  beforeEach(() => setWebImagesEnabled(false));
  afterEach(() => setWebImagesEnabled(true));

  const srcs = (html: string) => Array.from(new DOMParser().parseFromString(html, 'text/html').querySelectorAll('img'))
    .map(i => i.getAttribute('src') ?? '');

  it('replaces every spelling of a web source in raw HTML and keeps the original', () => {
    const html = [
      '<img src="https://h.test/1.png">', "<img src='//h.test/2.png'>", '<img src=https://h.test/3.png>',
      '<IMG SRC="HTTPS://h.test/4.png">', '<img src="&#104;ttps://h.test/5.png">', '<img src="https:/h.test/6.png">',
      '<img src="ht&Tab;tps://h.test/7.png">', '<img alt="x" src = "https:h.test/8.png" width=3>',
    ].join('');
    const out = blockWebImagesInHtml(html);
    for (const s of srcs(out)) expect(s).toMatch(/^data:image\/svg\+xml/);
    expect(out).not.toMatch(/\ssrc=(?:"|')?(?:https?:|\/\/)/i);
    expect(out.match(/data-original-src=/g)).toHaveLength(8);
  });

  it('leaves local and data sources alone', () => {
    const html = '<img src="a.png"><img src="data:image/png;base64,AA"><img src="blob:x">';
    expect(blockWebImagesInHtml(html)).toBe(html);
  });

  it('moves web srcset candidates out of img and source tags', () => {
    const out = blockWebImagesInHtml('<picture><source srcset="https://h.test/a.png 1x"><img src="a.png" srcset="//h.test/b.png 2x"></picture>');
    expect(out).not.toMatch(/\ssrcset=/i);
    expect(out).toContain('data-original-srcset="https://h.test/a.png 1x"');
  });

  it('replaces web targets in Markdown images, angle brackets and reference definitions', () => {
    const md = [
      '![a](https://h.test/1.png)', '![b](//h.test/2.png "t")', '![c](<https://h.test/3 x.png>)',
      '![d][r]', '', '[r]: https://h.test/4.png', '[link]: https://h.test/page',
    ].join('\n');
    const out = blockWebImagesInMarkdown(md);
    expect(out).not.toMatch(/h\.test\/\d/);
    expect(out).toContain('[link]: https://h.test/page');
    expect(out).toContain('![b](data:image/png;base64,');
  });

  it('adds one document policy that allows only same-origin, data and blob images and no plugin content', () => {
    document.head.querySelectorAll('meta[data-mermark-web-images]').forEach(m => m.remove());
    enforceWebImagePolicy();
    enforceWebImagePolicy();
    const metas = document.head.querySelectorAll('meta[http-equiv="Content-Security-Policy"][data-mermark-web-images]');
    expect(metas).toHaveLength(1);
    expect(metas[0].getAttribute('content')).toBe(WEB_IMAGE_POLICY);
    expect(WEB_IMAGE_POLICY).toBe("img-src 'self' data: blob:; object-src 'none'");
    metas.forEach(m => m.remove());
  });
});

describe('policy while web images are on', () => {
  beforeEach(() => setWebImagesEnabled(true));
  it('changes nothing', () => {
    const html = '<img src="https://h.test/1.png">';
    expect(blockWebImagesInHtml(html)).toBe(html);
    expect(blockWebImagesInMarkdown('![a](//h.test/1.png)')).toBe('![a](//h.test/1.png)');
  });
});

describe('Markdown placeholder in a rendered Marp deck', () => {
  beforeEach(() => setWebImagesEnabled(false));
  afterEach(() => setWebImagesEnabled(true));

  const render = (md: string, options: ConstructorParameters<typeof Marp>[0] = {}) =>
    new Marp(options).render(blockWebImagesInMarkdown(md)).html;

  it.each([{ html: false }, {}])('is an image, not text, and no web address remains (%j)', (options) => {
    const html = render(['---', 'marp: true', '---', '', '# T', '', '![a](https://h.test/1.png)', '', '![w:100](//h.test/2.png "t")', '', '![d][r]', '', '[r]: https://h.test/3.png'].join('\n'), options);
    expect(html).not.toContain('![');
    expect(html).not.toContain('h.test');
    expect((html.match(/<img[^>]+src="data:image\/png;base64,/g) ?? []).length).toBe(3);
  });

  it('turns a background image into a neutral background, without raw text', () => {
    const html = render(['---', 'marp: true', '---', '', '![bg](https://h.test/bg.png)', '', 'x'].join('\n'));
    expect(html).not.toContain('![');
    expect(html).not.toContain('h.test');
  });
});

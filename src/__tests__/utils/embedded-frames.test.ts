import { describe, it, expect } from 'vitest';
import { dropEmbeddedFramesFromDocument, dropEmbeddedFramesFromFragment } from '../../utils/embedded-frames';

const FRAME_SELECTOR = 'iframe,frame,frameset,object,embed,applet,portal,fencedframe';

function elementsIn(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = Array.from(doc.querySelectorAll(FRAME_SELECTOR)).map(el => el.tagName.toLowerCase());
  doc.querySelectorAll('template').forEach(t => found.push(...Array.from(t.content.querySelectorAll(FRAME_SELECTOR)).map(el => el.tagName.toLowerCase())));
  return found;
}

const EMBEDS: Array<[string, string]> = [
  ['https frame', '<iframe src="https://example.com/a.html" width="50" height="30"></iframe>'],
  ['http frame', '<iframe src="http://example.com/a.html"></iframe>'],
  ['protocol-relative frame', '<iframe src="//example.com/a.html"></iframe>'],
  ['frame with an inline document', '<iframe srcdoc="<p>inline</p><iframe src=https://example.com/x></iframe>"></iframe>'],
  ['frame of the app origin', '<iframe src="tauri://localhost/"></iframe><iframe src="http://tauri.localhost/"></iframe>'],
  ['frame with a blob address', '<iframe src="blob:http://tauri.localhost/0b1a"></iframe>'],
  ['object', '<object data="https://example.com/a.swf" type="application/x-shockwave-flash"></object>'],
  ['embed', '<embed src="https://example.com/a.pdf" type="application/pdf">'],
  ['applet', '<applet code="A.class" archive="https://example.com/a.jar"></applet>'],
  ['upper case and line breaks', '<IFRAME\nSRC="https://example.com/"\n></IFRAME>'],
  ['slash instead of a space', '<iframe/src="https://example.com/"></iframe>'],
  ['frame inside an svg foreignObject', '<svg viewBox="0 0 10 10"><foreignObject><iframe src="https://example.com/"></iframe></foreignObject></svg>'],
  ['frame inside a template', '<template><iframe src="https://example.com/"></iframe></template>'],
  ['frame inside a noscript', '<noscript><iframe src="https://example.com/"></iframe></noscript>'],
];

describe('dropEmbeddedFramesFromFragment', () => {
  it.each(EMBEDS)('removes %s', (_name, markup) => {
    const out = dropEmbeddedFramesFromFragment(`<section><h1>Title</h1>${markup}<p>after</p></section>`);
    expect(elementsIn(`<body>${out}</body>`)).toEqual([]);
    expect(out).toContain('<h1>Title</h1>');
    expect(out).toContain('<p>after</p>');
  });

  it('removes a frame together with the fallback content inside it', () => {
    const out = dropEmbeddedFramesFromFragment('<p>a</p><iframe src="https://example.com/">fallback text</iframe><p>b</p>');
    expect(out).toBe('<p>a</p><p>b</p>');
  });

  it('removes a frame that is never closed, with the text the parser reads into it', () => {
    const out = dropEmbeddedFramesFromFragment('<p>before</p><iframe src="https://example.com/"><p>swallowed</p>');
    expect(out).toBe('<p>before</p>');
  });

  it('leaves content without such elements byte for byte as it was', () => {
    const deck = '<div class="marpit"><svg data-marpit-svg viewBox="0 0 1280 720"><foreignObject><section><h1>x</h1><p>an &lt;iframe&gt; in text</p><img src="a.png"></section></foreignObject></svg></div>';
    expect(dropEmbeddedFramesFromFragment(deck)).toBe(deck);
  });

  it('keeps a tag name that only appears as text or in a code block', () => {
    const deck = '<pre><code>&lt;iframe src="https://example.com/"&gt;&lt;/iframe&gt;</code></pre><style>/* <iframe> */</style>';
    expect(dropEmbeddedFramesFromFragment(deck)).toBe(deck);
  });

  it('does not touch a name that merely starts like a frame tag', () => {
    const deck = '<p>x</p><iframes-note>kept</iframes-note><embedded-card>kept</embedded-card>';
    expect(elementsIn(dropEmbeddedFramesFromFragment(deck))).toEqual([]);
    expect(dropEmbeddedFramesFromFragment(deck)).toContain('<iframes-note>kept</iframes-note>');
  });

  it('keeps an inline style and the rest of the slide when a frame is removed', () => {
    const out = dropEmbeddedFramesFromFragment('<style>.a{color:red}</style><section class="a">hi</section><iframe src="https://example.com/"></iframe>');
    expect(out).toBe('<style>.a{color:red}</style><section class="a">hi</section>');
  });

  it('is stable: a second run changes nothing', () => {
    const once = dropEmbeddedFramesFromFragment('<p>1</p><iframe src="https://example.com/"></iframe><object data="x"></object>');
    expect(dropEmbeddedFramesFromFragment(once)).toBe(once);
  });

  it('removes frames that only appear when the cleaned markup is parsed again', () => {
    // Serializing and parsing again must not bring a frame back.
    const out = dropEmbeddedFramesFromFragment('<svg><style><iframe src="https://example.com/"></iframe></style></svg><iframe src="https://example.com/"></iframe>');
    expect(elementsIn(`<body>${out}</body>`)).toEqual([]);
    expect(elementsIn(`<body>${dropEmbeddedFramesFromFragment(out)}</body>`)).toEqual([]);
  });
});

describe('dropEmbeddedFramesFromDocument', () => {
  const wrap = (body: string) => `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<title>T</title>\n<style>\n.x{color:red}\n</style>\n</head>\n<body>\n${body}\n</body>\n</html>`;

  it.each(EMBEDS)('removes %s', (_name, markup) => {
    const out = dropEmbeddedFramesFromDocument(wrap(`<p>one</p>${markup}<p>two</p>`));
    expect(elementsIn(out)).toEqual([]);
    expect(out).toMatch(/^<!DOCTYPE html>/);
    expect(out).toContain('<p>one</p>');
    expect(out).toContain('<p>two</p>');
    expect(out).toContain('.x{color:red}');
    expect(out).toContain('<title>T</title>');
  });

  it('removes frames that follow a closing body or html tag', () => {
    const out = dropEmbeddedFramesFromDocument(wrap('<p>x</p></body></html><iframe src="https://example.com/"></iframe><frameset><frame src="https://example.com/"></frameset>'));
    expect(elementsIn(out)).toEqual([]);
  });

  it('leaves a document without such elements byte for byte as it was', () => {
    const doc = wrap('<p>plain</p>');
    expect(dropEmbeddedFramesFromDocument(doc)).toBe(doc);
  });
});

// A <link> in content can make the engine request an address by itself: prefetch and
// prerender send a real request even where the page policy forbids the load.
const linksIn = (html: string): number => {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let count = doc.querySelectorAll('link').length;
  doc.querySelectorAll('template').forEach(t => { count += t.content.querySelectorAll('link').length; });
  return count;
};

const REL_VALUES = [
  'prefetch', 'prerender', 'preconnect', 'dns-prefetch', 'preload', 'modulepreload',
  'stylesheet', 'icon', 'manifest', 'alternate', 'canonical', 'next', 'import', 'unknown-value',
];

const LINKS: Array<[string, string]> = [
  ...REL_VALUES.map((rel): [string, string] => [`link rel=${rel}`, `<link rel="${rel}" href="https://example.com/x">`]),
  ['link with no rel', '<link href="https://example.com/x">'],
  ['upper case name and value', '<LINK REL="PREFETCH" HREF="HTTPS://example.com/x">'],
  ['several values in one rel', '<link rel="icon prefetch stylesheet" href="https://example.com/x">'],
  ['unquoted and slash-separated attributes', '<link/rel=prefetch/href=//example.com/x>'],
  ['protocol-relative address', '<link rel="prefetch" href="//example.com/x">'],
  ['http address', '<link rel="prerender" href="http://example.com/x">'],
  ['link with imagesrcset', '<link rel="preload" as="image" imagesrcset="https://example.com/x.png 1x">'],
  ['link inside a template', '<template><link rel="prefetch" href="https://example.com/x"></template>'],
  ['link inside a noscript', '<noscript><link rel="prefetch" href="https://example.com/x"></noscript>'],
  ['link inside an svg', '<svg viewBox="0 0 10 10"><link rel="prefetch" href="https://example.com/x"></svg>'],
  ['link inside an inline srcdoc frame', '<iframe srcdoc="<link rel=prefetch href=https://example.com/x>"></iframe>'],
];

describe('links in deck content', () => {
  it.each(LINKS)('fragment: removes %s', (_name, markup) => {
    const out = dropEmbeddedFramesFromFragment(`<section><h1>Title</h1>${markup}<p>after</p></section>`);
    expect(linksIn(`<body>${out}</body>`)).toBe(0);
    expect(out).toContain('<h1>Title</h1>');
    expect(out).toContain('<p>after</p>');
  });

  it.each(LINKS)('document: removes %s', (_name, markup) => {
    const doc = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<title>T</title>\n<style>\n.x{color:red}\n</style>\n</head>\n<body>\n<p>one</p>${markup}<p>two</p>\n</body>\n</html>`;
    const out = dropEmbeddedFramesFromDocument(doc);
    expect(linksIn(out)).toBe(0);
    expect(out).toContain('<p>one</p>');
    expect(out).toContain('<p>two</p>');
    expect(out).toContain('.x{color:red}');
  });

  it('removes a link after the closing body and html tags', () => {
    const out = dropEmbeddedFramesFromDocument('<!DOCTYPE html><html><head></head><body><p>x</p></body></html><link rel="prefetch" href="https://example.com/x">');
    expect(linksIn(out)).toBe(0);
  });

  it('removes a link that sits in the head of the document', () => {
    const out = dropEmbeddedFramesFromDocument('<!DOCTYPE html><html><head><link rel="prerender" href="https://example.com/x"><title>T</title></head><body><p>x</p></body></html>');
    expect(linksIn(out)).toBe(0);
    expect(out).toContain('<title>T</title>');
  });

  it('keeps the text of a link element name and an anchor', () => {
    const deck = '<p>a &lt;link rel="prefetch"&gt; in text</p><pre><code>&lt;link rel="prefetch" href="x"&gt;</code></pre><a href="https://example.com/">a link</a><linkage-note>kept</linkage-note>';
    expect(dropEmbeddedFramesFromFragment(deck)).toBe(deck);
  });

  it('is stable: a second run changes nothing', () => {
    const once = dropEmbeddedFramesFromFragment('<p>1</p><link rel="prefetch" href="https://example.com/x"><iframe src="https://example.com/"></iframe>');
    expect(dropEmbeddedFramesFromFragment(once)).toBe(once);
  });
});

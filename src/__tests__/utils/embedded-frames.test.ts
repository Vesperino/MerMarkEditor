import { describe, it, expect } from 'vitest';
import { cleanMarkup, dropEmbeddedFramesFromDocument, dropEmbeddedFramesFromFragment } from '../../utils/embedded-frames';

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

const wrapDoc = (body: string) => `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n<title>T</title>\n</head>\n<body>\n${body}\n</body>\n</html>`;

describe('every listed element has its own case', () => {
  const EACH: Array<[string, string, string]> = [
    ['portal', '<portal src="https://example.com/p"></portal>', 'portal'],
    ['fencedframe', '<fencedframe src="https://example.com/f"></fencedframe>', 'fencedframe'],
  ];

  it.each(EACH)('fragment: %s', (_name, markup, selector) => {
    const out = dropEmbeddedFramesFromFragment(`<p>one</p>${markup}<p>two</p>`);
    expect(new DOMParser().parseFromString(`<body>${out}</body>`, 'text/html').querySelectorAll(selector).length).toBe(0);
    expect(out).not.toMatch(/example\.com/);
    expect(out).toContain('<p>one</p>');
  });

  it.each(EACH)('document: %s', (_name, markup, selector) => {
    const out = dropEmbeddedFramesFromDocument(wrapDoc(`<p>one</p>${markup}<p>two</p>`));
    expect(new DOMParser().parseFromString(out, 'text/html').querySelectorAll(selector).length).toBe(0);
    expect(out).not.toMatch(/example\.com/);
    expect(out).toContain('<p>one</p>');
  });

  // A frameset only becomes an element in place of the body, so it needs a document of its own.
  it('document: a frameset in place of the body, with its frames', () => {
    const doc = '<!DOCTYPE html><html><head><title>T</title></head><frameset cols="50%,50%"><frame src="https://example.com/a"><frame src="https://example.com/b"></frameset></html>';
    expect(new DOMParser().parseFromString(doc, 'text/html').querySelectorAll('frameset,frame').length).toBe(3);
    const out = dropEmbeddedFramesFromDocument(doc);
    expect(out).not.toMatch(/frameset|<frame|example\.com/);
    expect(out).toContain('<title>T</title>');
  });
});

describe('a template inside an svg', () => {
  // In an svg a template is a plain foreign element: it has no content fragment.
  const SVG_TEMPLATE = '<svg viewBox="0 0 10 10"><template><p>inside</p></template></svg>';

  it('does not throw, and still removes what follows', () => {
    const markup = `<p>a</p>${SVG_TEMPLATE}<iframe src="https://example.com/"></iframe><link rel="prefetch" href="https://example.com/x"><p>b</p>`;
    expect(() => dropEmbeddedFramesFromFragment(markup)).not.toThrow();
    const out = dropEmbeddedFramesFromFragment(markup);
    expect(out).not.toMatch(/example\.com/);
    expect(out).toContain('<p>a</p>');
    expect(out).toContain('<p>b</p>');
    expect(out).toContain('<template>');
  });

  it('works in a document, next to a real template that holds a frame', () => {
    const doc = wrapDoc(`${SVG_TEMPLATE}<template><iframe src="https://example.com/"></iframe></template><embed src="https://example.com/e">`);
    expect(() => dropEmbeddedFramesFromDocument(doc)).not.toThrow();
    expect(dropEmbeddedFramesFromDocument(doc)).not.toMatch(/example\.com/);
  });

  it('removes a frame placed inside it', () => {
    const out = dropEmbeddedFramesFromFragment('<svg><template><iframe src="https://example.com/"></iframe></template></svg><p>x</p>');
    expect(out).not.toMatch(/iframe|example\.com/);
  });
});

describe('noscript', () => {
  // With scripts off the parser reads the inside as markup, with scripts on as text.
  // The first payload ends the element in the first reading and not in the second.
  const PAYLOADS = [
    '<noscript><p title="</noscript><iframe src=https://example.com/a>"></noscript>',
    '<noscript><style></noscript><iframe src=https://example.com/b></iframe><link rel=prefetch href=https://example.com/c></style></noscript>',
    '<noscript><iframe src="https://example.com/d"></iframe></noscript>',
    '<noscript>plain text</noscript>',
  ];

  it.each(PAYLOADS)('fragment: removes the element with all of its content (%#)', (markup) => {
    const out = dropEmbeddedFramesFromFragment(`<p>one</p>${markup}<p>two</p>`);
    expect(out).not.toMatch(/noscript|iframe|<link|example\.com|plain text/i);
    expect(out).toContain('<p>one</p>');
  });

  it.each(PAYLOADS)('document: removes the element with all of its content (%#)', (markup) => {
    const out = dropEmbeddedFramesFromDocument(wrapDoc(`<p>one</p>${markup}<p>two</p>`));
    expect(out).not.toMatch(/noscript|iframe|<link|example\.com|plain text/i);
    expect(out).toContain('<p>one</p>');
  });

  it('what is left reads the same with and without scripts', () => {
    // Insert the result into a document that runs the page's way (innerHTML on an element).
    const out = dropEmbeddedFramesFromFragment(`<p>one</p>${PAYLOADS[0]}${PAYLOADS[1]}<p>two</p>`);
    const holder = document.createElement('div');
    holder.innerHTML = out;
    expect(holder.querySelectorAll('iframe,link,noscript').length).toBe(0);
  });
});

describe('unchanged input comes back as it was written', () => {
  it('fragment: no normalising of quotes, case or spacing', () => {
    const markup = "<p class=a>x</p><iframes-note  data-x='1'>k</iframes-note><LINKAGE-note>k</LINKAGE-note>";
    expect(dropEmbeddedFramesFromFragment(markup)).toBe(markup);
  });

  it('document: no normalising either', () => {
    const doc = "<html><body><p class=a>x</p><iframes-note  data-x='1'>k</iframes-note>";
    expect(dropEmbeddedFramesFromDocument(doc)).toBe(doc);
  });
});

describe('cleanMarkup passes', () => {
  const hit = '<p>a</p><iframe src="x"></iframe>';

  it('returns the text of the pass before the first one that finds nothing', () => {
    const calls: string[] = [];
    const out = cleanMarkup(hit, (text) => {
      calls.push(text);
      return calls.length === 1 ? { removed: 1, text: 'step one' } : { removed: 0, text: 'step two (not to be returned)' };
    });
    expect(out).toBe('step one');
    expect(calls).toEqual([hit, 'step one']);
  });

  it('shows the text as text, with every angle bracket and ampersand escaped, when passes never settle', () => {
    let calls = 0;
    const out = cleanMarkup(hit, () => {
      calls++;
      return { removed: 1, text: 'x<iframe src="a&b">y</iframe>' };
    }, 3);
    expect(calls).toBe(3);
    expect(out).toBe('x&lt;iframe src="a&amp;b"&gt;y&lt;/iframe&gt;');
    expect(out).not.toContain('<');
  });

  it('does not call the parser at all for markup that cannot hold such an element', () => {
    let calls = 0;
    const out = cleanMarkup('<p>a &lt;iframe&gt;</p>', () => { calls++; return { removed: 0, text: '' }; });
    expect(calls).toBe(0);
    expect(out).toBe('<p>a &lt;iframe&gt;</p>');
  });
});

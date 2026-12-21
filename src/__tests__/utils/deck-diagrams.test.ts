import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => ({ writeTextFile: vi.fn() }));

import { save } from '@tauri-apps/plugin-dialog';
import { writeTextFile } from '@tauri-apps/plugin-fs';
import { renderDeck, addDeckDiagrams, buildStandaloneHtml, useMarpExport } from '../../composables/useMarpExport';
import { renderDeckDiagrams, stripActiveSvgContent } from '../../utils/deck-diagrams';
import { sanitizeDiagramSvg } from '../../utils/diagram-styles';

const DECK = '---\nmarp: true\n---\n\n# Title\n\n```mermaid\ngraph TD\n  A["x <b>&</b>"] --> B\n```\n\n---\n\n```js\nlet a = 1\n```\n';

const okSvg = (id: string) =>
  `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>#${id} .n{fill:red}</style><g class="n"><rect width="5" height="5"/></g></svg>`;

afterEach(() => vi.clearAllMocks());

/** The part of an exported deck that is not Marp's own browser script. */
const withoutMarpScript = (html: string) => html.replace(/<script>[\s\S]*?<\/script>/g, '');

describe('mermaid blocks in an exported deck', () => {
  it('turns the code block into a static svg', async () => {
    const render = vi.fn(async (id: string, _code: string) => okSvg(id));
    const deck = await addDeckDiagrams(renderDeck(DECK), render);
    expect(render).toHaveBeenCalledTimes(1);
    // the code is passed decoded
    expect(render.mock.calls[0][1]).toContain('A["x <b>&</b>"] --> B');
    const html = buildStandaloneHtml(deck, 'deck');
    expect(html).toContain('<div class="mermaid-diagram"><svg');
    expect(html).not.toContain('language-mermaid');
    // other code blocks are untouched
    expect(html).toContain('language-js');
    expect(html).toContain('.mermaid-diagram');
    const own = withoutMarpScript(html);
    expect(own).not.toMatch(/<script/i);
    expect(own).not.toMatch(/\son\w+\s*=/i);
  });

  it('leaves a deck without diagrams byte for byte as it was', async () => {
    const deck = renderDeck('# plain\n\n```js\nx\n```\n');
    const render = vi.fn();
    expect(await addDeckDiagrams(deck, render)).toBe(deck);
    expect(render).not.toHaveBeenCalled();
  });

  it('keeps the code block of a diagram that fails and still draws the others', async () => {
    const md = '```mermaid\nbroken\n```\n\n```mermaid\ngraph TD\nA-->B\n```\n';
    const render = vi.fn(async (id: string, code: string) => {
      if (code.startsWith('broken')) throw new Error('Parse error');
      return okSvg(id);
    });
    const html = (await addDeckDiagrams(renderDeck(md), render)).html;
    expect(html).toContain('<code class="language-mermaid">broken');
    expect(html.match(/<div class="mermaid-diagram">/g)).toHaveLength(1);
  });

  it('keeps the code block when the renderer returns something that is not an svg', async () => {
    const html = (await renderDeckDiagrams(renderDeck(DECK).html, async () => '<p>no</p>'));
    expect(html).toContain('language-mermaid');
  });

  it('gives no executable content for a hostile diagram', async () => {
    const hostile = (id: string) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)">
      <script>alert(1)</script>
      <style>@import url(https://evil.example/a.css); #${id} .a{background:url(https://evil.example/b.png)} body{display:none}</style>
      <a href="javascript:alert(1)" xlink:href="JaVa&#x09;script:alert(2)"><text onclick="alert(3)">link</text></a>
      <a href="https://example.com/ok"><text>fine</text></a>
      <image href="https://evil.example/c.png"/>
      <use href="https://evil.example/d.svg#x"/>
      <foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">
        <img src=x onerror="alert(4)"><img src="https://evil.example/e.png" srcset="https://evil.example/f.png 2x">
        <iframe src="https://evil.example"></iframe><a href="  javascript:alert(5)">j</a>
        <div style="background:url(https://evil.example/g.png)">s</div>
      </div></foreignObject>
      <set attributeName="href" to="javascript:alert(6)"/>
    </svg>`;
    const out = (await addDeckDiagrams(renderDeck(DECK), async (id) => hostile(id))).html;
    expect(out).toContain('<svg');
    const whole = withoutMarpScript(out);
    const own = whole.slice(whole.indexOf('mermaid-diagram'));
    // everything after the diagram counts too, not only up to its first closing tag
    const diagram = own;
    expect(diagram).not.toMatch(/<script/i);
    expect(diagram).not.toMatch(/\son[a-z]+\s*=/i);
    expect(diagram).not.toMatch(/javascript:/i);
    expect(diagram).not.toMatch(/evil\.example/);
    expect(diagram).not.toMatch(/<(iframe|image|set|img)\b|<use\s/i);
    expect(diagram).not.toMatch(/@import/i);
    // an ordinary web link stays a link
    expect(diagram).toContain('href="https://example.com/ok"');
    expect(diagram).toContain('fine');
  });

  it('strips handlers, scripts and outside addresses from an svg fragment', () => {
    const fragment = sanitizeDiagramSvg('<svg id="d"><g onmouseover="x()"><image xlink:href="data:image/svg+xml;base64,AAAA"/><image href="data:image/png;base64,AAAA"/></g></svg>');
    stripActiveSvgContent(fragment);
    const box = document.createElement('div');
    box.appendChild(fragment);
    expect(box.innerHTML).not.toMatch(/onmouseover/);
    expect(box.querySelectorAll('image')).toHaveLength(1);
    expect(box.innerHTML).toContain('data:image/png');
  });
});

/** Runs the last clean-up on an svg given as text and returns what is left. */
function cleaned(svg: string): string {
  const fragment = sanitizeDiagramSvg(svg);
  stripActiveSvgContent(fragment);
  const box = document.createElement('div');
  box.appendChild(fragment);
  return box.innerHTML;
}

/** Wraps html in a label box, where the parser reads it as html. */
const inLabel = (html: string) =>
  `<svg id="d" xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">${html}</div></foreignObject></svg>`;

describe('diagram clean-up rules', () => {
  it('drops srcset and the data attribute', () => {
    const out = cleaned(inLabel('<img src="data:image/png;base64,AAAA" srcset="https://evil.example/f.png 2x"><p data="https://evil.example/x">t</p>'));
    expect(out).not.toMatch(/srcset/i);
    expect(out).not.toMatch(/\sdata=/i);
    expect(out).toContain('data:image/png');
  });

  it('drops the ping attribute of a link and keeps the link itself', () => {
    const out = cleaned(inLabel('<a href="https://example.com/page" ping="https://example.com/track">go</a>'));
    expect(out).not.toMatch(/ping/i);
    expect(out).toContain('href="https://example.com/page"');
  });

  it.each(['object', 'embed', 'applet', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'audio', 'video', 'portal'])(
    'removes the %s element',
    (tag) => {
      const out = cleaned(inLabel(`<${tag} id="x" name="x"></${tag}><p>kept</p>`));
      expect(out.toLowerCase()).not.toContain(`<${tag}`);
      expect(out).toContain('kept');
    },
  );

  it('removes script elements, in html and in svg', () => {
    const out = cleaned('<svg id="d"><script>alert(1)</script><g><script href="https://evil.example/a.js"></script></g></svg>');
    expect(out.toLowerCase()).not.toContain('<script');
    expect(cleaned(inLabel('<script>alert(1)</script><p>kept</p>')).toLowerCase()).not.toContain('<script');
  });

  it('removes feImage and the animation elements', () => {
    const out = cleaned('<svg id="d"><filter id="f"><feImage href="data:image/png;base64,AAAA"/></filter><rect><animate attributeName="x" to="1"/><animateTransform attributeName="transform"/><animateMotion/></rect></svg>');
    expect(out.toLowerCase()).not.toMatch(/feimage|<animate/);
    expect(out).toContain('<rect');
  });

  it('reads an address without the blanks a browser ignores', () => {
    const out = cleaned('<svg id="d"><a href="ht\ttps://example.com/a"><text>one</text></a><a href="\n  https://example.com/b "><text>two</text></a><a href="java&#x09;script:alert(1)"><text>three</text></a></svg>');
    expect(out).toContain('example.com/a');
    expect(out).toContain('example.com/b');
    expect(out.toLowerCase()).not.toContain('script:');
  });

  it('decodes the code of a block once', async () => {
    const render = vi.fn(async (id: string, _code: string) => okSvg(id));
    const html = '<pre is="marp-pre"><code class="language-mermaid">A[&amp;lt;b&amp;gt; &amp;amp; &lt;i&gt; &quot;q&quot; &#39;s&#39;]</code></pre>';
    await renderDeckDiagrams(html, render);
    expect(render.mock.calls[0][1]).toBe('A[&lt;b&gt; &amp; <i> "q" \'s\']');
  });

  it('turns the line break markers of a label into line breaks', async () => {
    const render = vi.fn(async (id: string, _code: string) => okSvg(id));
    await renderDeckDiagrams('<pre><code class="language-mermaid">A[one__BR__two\\nthree]</code></pre>', render);
    expect(render.mock.calls[0][1]).toBe('A[one<br/>two<br/>three]');
  });
});

describe('diagram references to other places', () => {
  const ref = (name: string, value: string) => cleaned(`<svg id="d"><defs><marker id="arrowhead"/></defs><rect ${name}="${value.replace(/"/g, '&quot;')}"/></svg>`);

  it.each([
    'mask', 'marker-start', 'marker-mid', 'marker-end', 'clip-path', 'filter', 'fill', 'stroke', 'cursor',
  ])('removes an outside address from %s', (name) => {
    for (const value of [
      'url(https://evil.example/a.svg#m)',
      "url('https://evil.example/a.svg#m')",
      'url("//evil.example/a.svg#m")',
      'url( https://evil.example/a.svg#m )',
      'URL(https://evil.example/a.svg#m)',
      'url(a.svg#m)',
      'url(data:image/svg+xml;base64,AAAA)',
      'u\\72l(https://evil.example/a.svg#m)',
      '\\75rl(https://evil.example/a.svg#m)',
      'ur/**/l(https://evil.example/a.svg#m)',
      'url(#ok) url(https://evil.example/a.svg#m)',
      'url(https://evil.example/a.svg#m) red',
    ]) {
      expect(ref(name, value), `${name}=${value}`).not.toMatch(new RegExp(`\\s${name}=`));
    }
  });

  it.each(['mask', 'marker-start', 'marker-end', 'clip-path', 'filter', 'fill'])('keeps a reference into the diagram in %s', (name) => {
    for (const value of ['url(#arrowhead)', 'url("#arrowhead")', "url('#arrowhead')", 'url( #arrowhead )', 'URL(#arrowhead)', 'url(#arrowhead) red']) {
      expect(ref(name, value), `${name}=${value}`).toMatch(new RegExp(`\\s${name}=`));
    }
  });

  it('keeps ordinary values', () => {
    const out = cleaned('<svg id="d"><rect fill="#ff0000" stroke="none" cursor="pointer" class="n" d="M0 0"/></svg>');
    expect(out).toContain('fill="#ff0000"');
    expect(out).toContain('cursor="pointer"');
  });

  it('removes a style attribute that loads from outside, and keeps a clean one', () => {
    const out = cleaned(inLabel(
      '<p style="background:url(https://evil.example/a.png)">a</p>'
      + '<p style="background-image:image-set(\'https://evil.example/b.png\' 1x)">b</p>'
      + '<p style="background-image:image(\'https://evil.example/c.png\')">c</p>'
      + '<p style="color:red;fill:url(#arrowhead)">d</p>',
    ));
    expect(out).not.toContain('evil.example');
    expect(out).not.toMatch(/image-set|image\(/);
    expect(out).toContain('color:red');
    expect(out).toContain('url(#arrowhead)');
  });

  it('removes loading functions from a style attribute in the final clean-up', () => {
    for (const style of [
      "background-image:image-set('https://evil.example/a.png' 1x)",
      "background-image:-webkit-image-set(\"https://evil.example/a.png\" 1x)",
      "background-image:image('https://evil.example/a.png')",
      "content:src('https://evil.example/a.png')",
      "background:\\69mage-set('https://evil.example/a.png' 1x)",
      "width:expression(alert(1))",
      "@import 'https://evil.example/a.css'",
    ]) {
      const box = document.createElement('div');
      box.innerHTML = `<p style="${style.replace(/"/g, '&quot;')}">a</p>`;
      stripActiveSvgContent(box);
      expect(box.innerHTML, style).not.toMatch(/style=/);
    }
  });

  it('removes a style attribute from the final clean-up even when it was not checked before', () => {
    const box = document.createElement('div');
    box.innerHTML = '<p style="background:UR\\4c(https://evil.example/a.png)">a</p><p style="behavior:url(x.htc)">b</p>';
    stripActiveSvgContent(box);
    expect(box.innerHTML).not.toMatch(/style=/);
  });

  it('keeps the diagram style and drops the outside parts of it', () => {
    const out = cleaned('<svg id="d"><style>@import url(https://evil.example/a.css); #d .n{fill:red} #d .m{background:url(https://evil.example/b.png);stroke:blue} #d .k{marker-end:url(#arrowhead)}</style><rect class="n"/></svg>');
    expect(out).toContain('<style>');
    expect(out).toContain('fill:red');
    expect(out).toContain('stroke:blue');
    expect(out).toContain('url(#arrowhead)');
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('@import');
  });

  it('checks the style of a drawn diagram before the final clean-up', async () => {
    const svg = (id: string) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@import url(https://evil.example/a.css); #${id} .m{background:url(https://evil.example/b.png);stroke:blue}</style><rect class="m"/></svg>`;
    const out = await renderDeckDiagrams(renderDeck(DECK).html, async (id) => svg(id));
    expect(out).toContain('<style>');
    expect(out).toContain('stroke:blue');
    expect(out).not.toContain('evil.example');
  });

  it('removes a style element that still reaches outside', () => {
    const box = document.createElement('div');
    box.innerHTML = '<svg id="d"><style>@import url(https://evil.example/a.css);</style><style>.a{fill:url(https://evil.example/b.svg#x)}</style><style>.a{fill:red}</style></svg>';
    stripActiveSvgContent(box);
    expect(box.querySelectorAll('style')).toHaveLength(1);
    expect(box.innerHTML).toContain('fill:red');
  });

  it('keeps the arrow heads of a diagram that points into itself', async () => {
    const svg = (id: string) => `<svg id="${id}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><marker id="arrowhead"><path d="M0 0"/></marker></defs><path d="M0 0L5 5" marker-end="url(#arrowhead)" style="mask:url(https://evil.example/m.svg#m)" mask="url(https://evil.example/m.svg#m)"/></svg>`;
    const out = (await renderDeckDiagrams(renderDeck(DECK).html, async (id) => svg(id)));
    expect(out).toContain('marker-end="url(#arrowhead)"');
    expect(out).not.toContain('evil.example');
  });
});

describe('HTML deck export writes the diagrams', () => {
  it('writes a file with a static svg for the mermaid block', async () => {
    vi.mocked(save).mockResolvedValue('C:/out/deck.html');
    const mermaid = (await import('mermaid')).default;
    const spy = vi.spyOn(mermaid, 'render').mockImplementation(async (id: string) => ({ svg: okSvg(id), bindFunctions: undefined }) as never);
    await useMarpExport().exportMarp(DECK, 'deck');
    expect(spy).toHaveBeenCalledTimes(1);
    const written = vi.mocked(writeTextFile).mock.calls[0][1] as string;
    expect(written).toContain('<div class="mermaid-diagram"><svg');
    expect(written).not.toContain('language-mermaid');
    spy.mockRestore();
  }, 60000);

  it('still writes the file, with the code block, when the engine fails', async () => {
    vi.mocked(save).mockResolvedValue('C:/out/deck.html');
    const mermaid = (await import('mermaid')).default;
    const spy = vi.spyOn(mermaid, 'render').mockRejectedValue(new Error('boom'));
    await useMarpExport().exportMarp(DECK, 'deck');
    const written = vi.mocked(writeTextFile).mock.calls[0][1] as string;
    expect(written).toContain('language-mermaid');
    expect(written).not.toContain('mermaid-diagram"');
    spy.mockRestore();
  }, 60000);
});

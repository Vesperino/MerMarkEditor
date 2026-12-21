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
    const own = out.slice(out.indexOf('mermaid-diagram'));
    const diagram = own.slice(0, own.indexOf('</svg>') + 6);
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

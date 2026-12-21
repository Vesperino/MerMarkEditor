import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  hasOutsideReference,
  sanitizeDiagramStyleText,
  sanitizeDiagramSvg,
  sanitizeInlineStyle,
  setDiagramSvg,
} from '../../utils/diagram-styles';

const ID = 'd1';
const clean = (css: string) => sanitizeDiagramStyleText(css, ID);
const rule = (body: string) => `#d1 .node{${body}}`;

describe('styles of a rendered diagram: nothing reaches outside', () => {
  it('checks a selector with very many comments in a short time', () => {
    const css = `#d1 ${'/**/ '.repeat(60000)}.node{fill:red}`;
    const started = Date.now();
    expect(clean(css)).toBe(css);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('keeps what Mermaid itself writes, byte for byte', () => {
    const css =
      '#d1{font-family:"trebuchet ms",verdana,arial,sans-serif;font-size:16px;fill:#333;}' +
      '@keyframes edge-animation-frame{from{stroke-dashoffset:0;}}' +
      '@keyframes dash{to{stroke-dashoffset:0;}}' +
      '#d1 .edge-animation-slow{stroke-dasharray:9,5!important;animation:dash 50s linear infinite;}' +
      '#d1 .error-icon{fill:#552222;}#d1 .node rect,#d1 .node circle{fill:#ECECFF;stroke:#9370DB;stroke-width:1px;}' +
      '#d1 .marker{fill:#333333;stroke:#333333;}#d1 .m{marker-end:url(#d1_arrow);filter:url( "#glow" );}' +
      '#d1 :root{--mermaid-font-family:"trebuchet ms",verdana;}' +
      '#d1 .flowchart-link{stroke:#333;fill:none;}#d1 p{margin:0;}#d1 > g > *{stroke:red}' +
      '@media (max-width:600px){#d1 .label{font-size:12px}}' +
      '/* a comment */#d1 .x{fill:rgb(1 2 3 / 50%)}';
    expect(clean(css)).toBe(css);
  });

  describe('addresses', () => {
    it.each([
      ['plain', 'background:url(https://example.com/p.png)'],
      ['protocol relative', 'background:url(//example.com/p.png)'],
      ['quoted', 'background:url("https://example.com/p.png")'],
      ['single quoted, spaced', "background:url(  'https://example.com/p.png'  )"],
      ['data address', 'background:url(data:image/svg+xml;base64,AAAA)'],
      ['relative path', 'background:url(p.png)'],
      ['upper case', 'background:URL(https://example.com/p.png)'],
      ['mixed case', 'background:uRl(https://example.com/p.png)'],
      ['escaped letter', 'background:u\\72l(https://example.com/p.png)'],
      ['escaped first letter', 'background:\\75rl(https://example.com/p.png)'],
      ['escape with padding zeros', 'background:\\000075rl(https://example.com/p.png)'],
      ['escape with space terminator', 'background:\\75 rl(https://example.com/p.png)'],
      ['escaped, quoted', 'background:\\75\\72\\6c("https://example.com/p.png")'],
      ['escaped letter inside an unquoted address', 'background:url(https://example.\\63om/p.png)'],
      ['comment inside the parentheses', 'background:url(/**/https://example.com/p.png)'],
      ['white space and line breaks', 'background:url(\n  https://example.com/p.png\n)'],
      ['custom property value', '--x:url(https://example.com/p.png)'],
      ['fallback of var()', 'background:var(--none,url(https://example.com/p.png))'],
      ['inside a function', 'background:linear-gradient(red,blue),url(https://example.com/p.png)'],
      ['filter', 'filter:url(https://example.com/f.svg#a)'],
      ['cursor', 'cursor:url(https://example.com/c.cur),auto'],
      ['content', 'content:url(https://example.com/p.png)'],
      ['mask', '-webkit-mask-image:url(https://example.com/p.png)'],
      ['list style', 'list-style-image:url(https://example.com/p.png)'],
      ['border image', 'border-image-source:url(https://example.com/p.png)'],
      ['empty address', 'background:url()'],
      ['quoted address without a hash', 'background:url("")'],
      ['broken address', 'background:url(a"b)'],
      ['image-set', 'background:image-set("https://example.com/p.png" 1x)'],
      ['image-set with url', 'background:image-set(url(https://example.com/p.png) 1x)'],
      ['prefixed image-set', 'background:-webkit-image-set(url(https://example.com/p.png) 1x)'],
      ['escaped image-set', 'background:\\69mage-set("https://example.com/p.png" 1x)'],
      ['upper case image-set', 'background:IMAGE-SET("https://example.com/p.png" 1x)'],
      ['image()', 'background:image("https://example.com/p.png")'],
      ['cross-fade', 'background:cross-fade(url(https://example.com/p.png),red)'],
      ['element()', 'background:element(#x)'],
      ['paint()', 'background:paint(worklet)'],
      ['attr()', 'background:attr(data-x type(<url>))'],
      ['src()', 'background:src("https://example.com/p.png")'],
    ])('removes the declaration: %s', (_name, declaration) => {
      const out = clean(rule(`fill:red;${declaration};stroke:blue`));
      expect(hasOutsideReference(out)).toBe(false);
      expect(out).toBe(rule('fill:red;stroke:blue'));
    });

    it('keeps references to things inside the diagram', () => {
      for (const body of [
        'marker-end:url(#d1_arrow)',
        'filter:url( #glow )',
        'filter:url("#glow")',
        "fill:url('#grad')",
        'fill:url(#d1\\_grad)',
      ]) {
        expect(clean(rule(body))).toBe(rule(body));
      }
    });
  });

  describe('rules that load or declare something', () => {
    it.each([
      ['@import url', '@import url("https://example.com/a.css");'],
      ['@import string', '@import "https://example.com/a.css";'],
      ['@import without url(', "@import 'a.css';"],
      ['@import with media', '@import url(https://example.com/a.css) screen;'],
      ['@IMPORT', '@IMPORT "https://example.com/a.css";'],
      ['@import with escape', '@\\69mport "https://example.com/a.css";'],
      ['@import with comment before the semicolon', '@import "https://example.com/a.css"/**/;'],
      ['@namespace', '@namespace svg url(http://www.w3.org/2000/svg);'],
      ['@namespace with default', '@namespace url(https://example.com/ns);'],
      ['@charset', '@charset "utf-8";'],
      ['@font-face', '@font-face{font-family:x;src:url(https://example.com/f.woff2)}'],
      ['@font-face with local source', '@font-face{font-family:x;src:local(Arial)}'],
      ['@font-face, escaped', '@\\66ont-face{font-family:x;src:url(https://example.com/f.woff2)}'],
      ['@FONT-FACE', '@FONT-FACE{font-family:x;src:url(https://example.com/f.woff2)}'],
      ['@font-face in @media', '@media screen{@font-face{font-family:x;src:url(https://example.com/f.woff2)}}'],
      ['@property', '@property --x{syntax:"<color>";inherits:false;initial-value:red}'],
      ['@layer', '@layer base{body{display:none}}'],
      ['@container', '@container (min-width:1px){body{display:none}}'],
      ['@scope', '@scope (body){*{display:none}}'],
      ['@page', '@page{margin:0}'],
      ['unknown at-rule', '@unknown thing{body{display:none}}'],
      ['@keyframes with a loading step', '@keyframes k{from{background:url(https://example.com/p.png)}}'],
    ])('removes %s', (_name, atRule) => {
      const out = clean(`${atRule}${rule('fill:red')}`);
      expect(out).toBe(rule('fill:red'));
    });

    it('removes @import and @font-face written without the usual spacing', () => {
      expect(clean('@import"https://example.com/a.css";#d1 .a{fill:red}')).toBe('#d1 .a{fill:red}');
      expect(clean('@font-face{src:url(https://example.com/f.woff2)}#d1 .a{fill:red}')).toBe('#d1 .a{fill:red}');
      expect(clean('@import url(https://example.com/a.css)')).toBe('');
    });

    it('keeps keyframes and media rules that stay inside the diagram', () => {
      const css = '@keyframes k{from{fill:red}50%{fill:blue}to{fill:red}}@media screen{#d1 .a{fill:red}}';
      expect(clean(css)).toBe(css);
      expect(clean('@-webkit-keyframes k{to{fill:red}}')).toBe('@-webkit-keyframes k{to{fill:red}}');
    });
  });

  describe('selectors', () => {
    it.each([
      ['an element', 'body{display:none}'],
      ['everything', '*{display:none}'],
      ['a class', '.header{display:none}'],
      ['another id', '#app{display:none}'],
      ['an id that only starts the same', '#d10 .a{display:none}'],
      ['the root element', ':root{--x:1}'],
      ['html', 'html,body{display:none}'],
      ['the same id as a class', '.d1{display:none}'],
      ['an attribute of the id', '[id="d1"]{display:none}'],
      ['the id as a later part', 'body #d1{display:none}'],
      ['the next sibling', '#d1 + div{display:none}'],
      ['the next sibling, no spaces', '#d1+div{display:none}'],
      ['any later sibling', '#d1 ~ div{display:none}'],
      ['a sibling after a pseudo-class', '#d1:not(.x)+div{display:none}'],
      ['a sibling after a class of the root', '#d1.a~div{display:none}'],
      ['a comment before the combinator', '#d1/**/+/**/div{display:none}'],
      ['a selector that is nested', '#d1{body &{display:none}}'],
      ['a selector inside media', '@media screen{body{display:none}}'],
      ['an escaped element name', '\\62ody{display:none}'],
    ])('drops a rule for %s', (_name, css) => {
      expect(clean(`${css}${rule('fill:red')}`)).toBe(rule('fill:red'));
    });

    it('keeps the part of a list that is inside the diagram', () => {
      expect(clean('#d1 .a,body,#d1 .b{fill:red}')).toBe('#d1 .a,#d1 .b{fill:red}');
      expect(clean('#d1 .a,:is(a,b){fill:red}')).toBe('#d1 .a{fill:red}');
    });

    it('accepts the id written with escapes and descendants after other combinators', () => {
      expect(clean('#\\64 1 .a{fill:red}')).toBe('#\\64 1 .a{fill:red}');
      expect(clean('#d1 .a + .b{fill:red}')).toBe('#d1 .a + .b{fill:red}');
      expect(clean('#d1 > .a ~ .b{fill:red}')).toBe('#d1 > .a ~ .b{fill:red}');
      expect(clean('#d1 :where(a,b){fill:red}')).toBe('#d1 :where(a,b){fill:red}');
    });
  });

  describe('input that is not clean CSS', () => {
    it('drops everything it cannot read', () => {
      expect(clean('')).toBe('');
      expect(clean('#d1 .a{fill:red')).toBe('#d1 .a{fill:red}');
      expect(clean('#d1 .a{fill:red}}}body{display:none}')).toBe('#d1 .a{fill:red}');
      expect(clean('#d1 .a')).toBe('');
      expect(clean('{{{{')).toBe('');
      expect(clean('}')).toBe('');
      expect(clean('@media')).toBe('');
      expect(clean('"unterminated')).toBe('');
    });

    it('does not let a closing brace inside a string or comment end a rule early', () => {
      expect(clean('#d1 .a{content:"}body{display:none}";fill:red}')).toBe('#d1 .a{content:"}body{display:none}";fill:red}');
      expect(clean('#d1 .a{fill:red/*}body{display:none}*/}')).toBe('#d1 .a{fill:red/*}body{display:none}*/}');
    });

    it('treats the rest of the text after an unterminated string as part of the string', () => {
      expect(clean(rule('fill:red;background:url("https://example.com/p.png'))).toBe(rule('fill:red;'));
    });

    it('drops a rule that contains a nested rule', () => {
      expect(clean('#d1{& + div{display:none}}#d1 .a{fill:red}')).toBe('#d1 .a{fill:red}');
      expect(clean('#d1 .a{fill:red;& .b{fill:blue}}')).toBe('');
    });

    it('handles deeply nested input without failing', () => {
      const deep = '@media a{'.repeat(50) + '#d1 .a{fill:red}' + '}'.repeat(50);
      expect(() => clean(deep)).not.toThrow();
      expect(clean(deep)).not.toContain('#d1');
      expect(() => clean('#d1 .a{fill:red;a:' + '('.repeat(20000) + '}')).not.toThrow();
    });

    it('leaves nothing behind that reaches outside, whatever the input', () => {
      const pieces = [
        'url(https://example.com/a)', 'u\\72l("x")', '@import "x";', '@font-face{src:url(x)}', 'body{', '#d1 .a{', '}',
        '{', 'fill:red;', 'background:image-set(url(x) 1x);', '/*', '*/', '"', "'", '\\', ';', '+', '~', '#d1', ' ',
        '@media screen{', '@keyframes k{', 'from{', 'attr(x)', '(', ')', 'URL(', '\\75rl(', ':root', '#d1 + b{',
      ];
      let seed = 12345;
      const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
      for (let n = 0; n < 3000; n++) {
        let css = '';
        for (let k = next() % 12; k >= 0; k--) css += pieces[next() % pieces.length];
        const out = clean(css);
        expect(hasOutsideReference(out), css).toBe(false);
        expect(clean(out), css).toBe(out);
        const code = out.replace(/\/\*[\s\S]*?(\*\/|$)/g, '').replace(/"[^"]*("|$)|'[^']*('|$)/g, '');
        expect(code, css).not.toMatch(/(^|[};{])\s*body\s*\{/i);
      }
    });
  });

  describe('style attributes', () => {
    it('drops declarations that reach outside and keeps the rest', () => {
      expect(sanitizeInlineStyle('fill:red;background:url(https://example.com/p.png);stroke:blue'))
        .toBe('fill:red;stroke:blue');
      expect(sanitizeInlineStyle('fill:red;stroke:blue')).toBe('fill:red;stroke:blue');
      expect(sanitizeInlineStyle('fill:url(#grad)')).toBe('fill:url(#grad)');
      expect(sanitizeInlineStyle('a:b}body{display:none')).toBe('');
    });
  });
});

describe('the rendered SVG', () => {
  const svg = (css: string, extra = '') =>
    `<svg id="d1" xmlns="http://www.w3.org/2000/svg"><style>${css}</style><g class="node" ${extra}><text>a &amp; b</text></g></svg>`;
  const html = (fragment: DocumentFragment) => {
    const box = document.createElement('div');
    box.appendChild(fragment);
    return box.innerHTML;
  };

  it('is left exactly as the browser parsed it when its styles are fine', () => {
    const css = '#d1 .node rect{fill:#ececff}#d1 .a{marker-end:url(#d1_arrow)}';
    const reference = document.createElement('div');
    reference.innerHTML = svg(css, 'style="fill:red"');
    expect(html(sanitizeDiagramSvg(svg(css, 'style="fill:red"')))).toBe(reference.innerHTML);
  });

  it('removes outside references from style elements and style attributes', () => {
    const out = html(sanitizeDiagramSvg(svg(
      '@import url(https://example.com/a.css);body{display:none}#d1 .a{background:url(https://example.com/p.png)}',
      'style="background:url(https://example.com/q.png);fill:red"',
    )));
    expect(out).not.toMatch(/example\.com|@import|body/);
    expect(out).toContain('fill:red');
  });

  it('checks the text after the browser decoded character references', () => {
    // `&#125;` is `}` once parsed: the rule that follows would be outside the diagram
    const out = html(sanitizeDiagramSvg(svg('#d1 .a{fill:red&#125;body{display:none}#d1 .b{fill:blue}')));
    expect(out).not.toContain('body');
    expect(out).toContain('#d1 .b{fill:blue}');
    expect(html(sanitizeDiagramSvg(svg('&#64;import url(https://example.com/a.css);#d1 .a{fill:red}'))))
      .not.toContain('example.com');
    expect(html(sanitizeDiagramSvg(svg('#d1 .a{background:u&#114;l(https://example.com/p.png)}'))))
      .not.toContain('example.com');
  });

  it('uses the id of the diagram itself as the scope', () => {
    const other = '<svg id="other"><style>#d1 .a{fill:red}#other .a{fill:blue}</style></svg>';
    const out = html(sanitizeDiagramSvg(other));
    expect(out).toContain('#other .a{fill:blue}');
    expect(out).not.toContain('#d1');
    expect(html(sanitizeDiagramSvg('<svg><style>#d1 .a{fill:red}</style></svg>'))).not.toContain('fill');
  });

  it('checks every style element, however the browser built the tree', () => {
    const fragment = sanitizeDiagramSvg(
      '<svg id="d1"><style>#d1 .a{fill:red}<b>x</b>body{display:none}</style></svg><style>body{display:none}</style>' +
      '<svg id="d1"><foreignObject><style>body{display:none}</style></foreignObject></svg>',
    );
    const styles = [...fragment.querySelectorAll('style')];
    expect(styles.length).toBeGreaterThan(1);
    for (const style of styles) expect(style.textContent).not.toContain('display:none');
  });

  it('puts the checked diagram into the container', () => {
    const box = document.createElement('div');
    box.innerHTML = '<p>old</p>';
    setDiagramSvg(box, svg('@import "https://example.com/a.css";#d1 .a{fill:red}'));
    expect(box.querySelector('p')).toBeNull();
    expect(box.querySelector('svg')).not.toBeNull();
    expect(box.innerHTML).not.toContain('example.com');
  });

  it('is used wherever the diagram view puts a rendered diagram into the page', () => {
    const source = readFileSync('src/components/MermaidNode.vue', 'utf8');
    expect(source.match(/setDiagramSvg\(\w+\.value, svg\)/g)).toHaveLength(2);
    expect(source).not.toMatch(/\.innerHTML = svg;/);
  });
});

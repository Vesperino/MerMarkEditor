import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { stripExternalStyleReferences } from '../../utils/mermaid-config';

const wrap = (css: string) => `<svg id="d1"><style>${css}</style><g marker-end="url(#d1_arrow)"></g></svg>`;

describe('styles inside a rendered diagram', () => {
  it('lose imports and outside addresses', () => {
    const out = stripExternalStyleReferences(wrap(
      '@import url("https://example.com/a.css");@import "//example.com/b.css";' +
      '#d1 .node{background:url(https://example.com/p.png)}#d1 .x{background:url( "//example.com/q.png" )}' +
      '#d1 .y{background:URL(data:image/svg+xml;base64,AAAA)}',
    ));
    expect(out).not.toMatch(/@import|example\.com|data:image/i);
    expect(out).toContain('#d1 .node{background:none}');
  });

  it('keep references to things inside the diagram and everything else', () => {
    const css = '#d1 .node rect{fill:#ececff;stroke:#9370db}#d1 .m{marker-end:url(#d1_arrow);filter:url( "#glow" )}';
    expect(stripExternalStyleReferences(wrap(css))).toBe(wrap(css));
  });

  it('leave markup outside style elements alone', () => {
    const svg = '<svg><a xlink:href="https://example.com"><text>url(https://example.com)</text></a></svg>';
    expect(stripExternalStyleReferences(svg)).toBe(svg);
  });

  it('is applied wherever the diagram view puts a rendered diagram into the page', () => {
    const source = readFileSync('src/components/MermaidNode.vue', 'utf8');
    expect(source.match(/\.innerHTML = stripExternalStyleReferences\(svg\)/g)).toHaveLength(2);
    expect(source).not.toMatch(/\.innerHTML = svg;/);
  });
});

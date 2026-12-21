import { describe, it, expect } from 'vitest';
import { Marp } from '@marp-team/marp-core';
import { bundleMarpMathFonts } from '../../utils/marp-fonts';

const deck = (front: string) => new Marp({ html: true }).render(`---\nmarp: true\n${front}---\n\n$x^2$\n`).css;

describe('bundled math fonts for slides', () => {
  it('replaces every CDN font address of a katex deck with an inline font', () => {
    const css = deck('math: katex\n');
    expect(css).toContain('cdn.jsdelivr.net/npm/katex');
    const local = bundleMarpMathFonts(css);
    expect(local).not.toMatch(/url\(\s*["']?https?:/);
    expect(local.match(/@font-face/g)).toHaveLength(css.match(/@font-face/g)!.length);
    expect(local).toContain('src:url("data:font/woff2;base64,');
  });

  it('leaves other styles and decks without katex fonts alone', () => {
    const css = deck('theme: uncover\n');
    expect(bundleMarpMathFonts(css)).toBe(css);
    expect(bundleMarpMathFonts('a{color:red}')).toBe('a{color:red}');
  });

  it('does not touch font addresses from other hosts', () => {
    const other = '@font-face{font-family:X;src:url(https://example.com/x.woff2) format("woff2")}';
    expect(bundleMarpMathFonts(other)).toBe(other);
  });
});

// Marp loads the KaTeX fonts of a `math: katex` deck from a CDN. The app only
// talks to its own origin for fonts, so for views inside the app the same
// font files are taken from the bundled KaTeX package (inlined as data URLs).
// The exported HTML file keeps the CDN addresses: it is opened outside the app.
const fonts = import.meta.glob<string>('../../node_modules/katex/dist/fonts/*.woff2', {
  eager: true, query: '?inline', import: 'default',
});

const CDN_FONT_SOURCE = /src:\s*url\(\s*(["']?)https:\/\/cdn\.jsdelivr\.net\/npm\/katex@[\w.-]+\/dist\/fonts\/(KaTeX_[\w-]+)\.woff2\1\s*\)[^;}]*/g;

export function bundleMarpMathFonts(css: string): string {
  return css.replace(CDN_FONT_SOURCE, (declaration, _quote: string, name: string) => {
    const url = fonts[`../../node_modules/katex/dist/fonts/${name}.woff2`];
    return url ? `src:url("${url}") format("woff2")` : declaration;
  });
}

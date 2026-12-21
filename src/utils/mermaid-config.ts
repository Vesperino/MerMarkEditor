/**
 * Security settings shared by every `mermaid.initialize()` call.
 *
 * `strict` makes Mermaid sanitize labels and drop `javascript:` links and
 * click callbacks. The `secure` list names settings a diagram's own
 * `%%{init}%%` block or front matter may not change. Mermaid protects only a
 * few of them by default, so the ones that can pull in outside content
 * (`themeCSS`, the font families) and the sanitizer's options are added.
 */
export const MERMAID_SECURE_KEYS = [
  // Mermaid's own defaults
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'suppressErrorRendering',
  'maxEdges',
  // Could load outside content or loosen the sanitizer
  'themeCSS',
  'fontFamily',
  'altFontFamily',
  'dompurifyConfig',
];

export const MERMAID_SECURITY_CONFIG = {
  securityLevel: 'strict' as const,
  secure: MERMAID_SECURE_KEYS,
};

/**
 * Defence in depth for the finished diagram: the styles inside a rendered
 * diagram may point only at things inside the diagram itself (`url(#marker)`).
 * Anything that would fetch from outside (`@import`, `url(https://...)`) is
 * removed before the SVG is put into the page.
 */
export function stripExternalStyleReferences(svg: string): string {
  return svg.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_match, open: string, css: string, close: string) =>
    open
    + css
      .replace(/@import\b[^;{}]*;?/gi, '')
      .replace(/url\((?!\s*['"]?\s*#)[^)]*\)/gi, 'none')
    + close);
}

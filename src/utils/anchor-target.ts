/**
 * Custom link targets: `<a id="x"></a>` and `<a name="x"></a>`.
 *
 * GitHub resolves `[text](#x)` against both. MerMark never puts the author's
 * value into a real `id`/`name` of the application DOM: a document could
 * otherwise shadow the app's own ids (`<a id="app">`) or `document` properties
 * (`<a name="cookie">`, DOM clobbering). The value lives in a namespaced
 * `data-*` attribute and link clicks resolve it with a plain string compare,
 * never through a CSS selector or getElementById.
 */
export const ANCHOR_ID_ATTR = 'data-anchor-id';
export const ANCHOR_NAME_ATTR = 'data-anchor-name';

const ANCHOR_NAME_PATTERN = /^[^\s"'<>&`=\\\u0000-\u001f\u007f]{1,128}$/;

/** Short, printable, free of characters that could break an HTML attribute. */
export const isValidAnchorName = (value: string | null | undefined): value is string =>
  typeof value === 'string' && ANCHOR_NAME_PATTERN.test(value);

/** First element whose custom target equals `target` (exact, case-sensitive like HTML ids). */
export function findAnchorElement(container: ParentNode, target: string): HTMLElement | null {
  for (const element of container.querySelectorAll<HTMLElement>(`[${ANCHOR_ID_ATTR}], [${ANCHOR_NAME_ATTR}]`)) {
    if (element.getAttribute(ANCHOR_ID_ATTR) === target || element.getAttribute(ANCHOR_NAME_ATTR) === target) return element;
  }
  return null;
}

const ANCHOR_HTML = /<a\b([^>]*\bdata-anchor-(?:id|name)=[^>]*)>\s*<\/a>/gi;

const attributeValue = (attributes: string, name: string): string | null =>
  attributes.match(new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find(value => value !== undefined) ?? null;

/** Visual-editor anchor elements back to their Markdown source form. */
export function anchorHtmlToMarkdown(html: string): string {
  return html.replace(ANCHOR_HTML, (_, attributes: string) => {
    const id = attributeValue(attributes, ANCHOR_ID_ATTR);
    const name = attributeValue(attributes, ANCHOR_NAME_ATTR);
    const parts = [
      isValidAnchorName(id) ? ` id="${id}"` : '',
      isValidAnchorName(name) ? ` name="${name}"` : '',
    ].join('');
    return parts ? `<a${parts}></a>` : '';
  });
}

/** Run `convert` over `html` without letting it strip or rewrite anchor elements. */
export function withAnchorsProtected(html: string, convert: (html: string) => string): string {
  const anchors: string[] = [];
  const protectedHtml = html.replace(ANCHOR_HTML, (match) => {
    anchors.push(anchorHtmlToMarkdown(match));
    return `\uE000${anchors.length - 1}\uE001`;
  });
  return convert(protectedHtml).replace(/\uE000(\d+)\uE001/g, (token, index) => anchors[Number(index)] ?? token);
}

/** Print/export documents are standalone, so the author's value can be a real id there. */
export function anchorTargetsToExportIds(html: string): string {
  return html.replace(/<a\b[^>]*\bdata-anchor-(?:id|name)=[^>]*>/gi, tag => tag
    .replace(/\bdata-anchor-id=/i, 'id=')
    .replace(/\bdata-anchor-name=/i, 'name='));
}

/** Does this Markdown source define the custom target? Used to find unrendered large-file chunks. */
export function markdownDefinesAnchor(markdown: string, target: string): boolean {
  if (!markdown.includes(target)) return false;
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`<a\\b[^>]*\\b(?:id|name)\\s*=\\s*(?:"${escaped}"|'${escaped}')`, 'i').test(markdown);
}

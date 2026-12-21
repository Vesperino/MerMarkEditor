/**
 * Policy for images that would be fetched from the internet.
 *
 * When loading is switched off:
 *  - an image source that is not a local path, `data:` or `blob:` is replaced by
 *    a local SVG placeholder that shows the address (the original address stays
 *    in `data-original-src`, so saving writes the same Markdown), and
 *  - the app document carries a Content-Security-Policy that only allows
 *    same-origin, `data:` and `blob:` images, so nothing else can be requested
 *    (CSS backgrounds, srcset, SVG images, raw HTML in rendered content, ...).
 */

const SETTINGS_KEY = 'mermark-settings';

/** null until the setting is pushed in or read from storage on first use. */
let webImagesState: boolean | null = null;

function readStoredPreference(): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_KEY);
    if (!raw) return true;
    return (JSON.parse(raw) as { loadWebImages?: unknown }).loadWebImages !== false;
  } catch {
    return true;
  }
}

/** Document-level policy applied while web images are off. */
export const WEB_IMAGE_POLICY = "img-src 'self' data: blob:; object-src 'none'";
const POLICY_MARKER = 'data-mermark-web-images';

/**
 * Adds the image policy to the document. A policy that is already active can
 * not be lifted by removing the tag, so it stays in place until the window is
 * reloaded; switching the setting back on only stops placeholders from being made.
 */
export function enforceWebImagePolicy(doc: Document | undefined = globalThis.document): void {
  if (!doc?.head || doc.head.querySelector(`meta[${POLICY_MARKER}]`)) return;
  const meta = doc.createElement('meta');
  meta.setAttribute('http-equiv', 'Content-Security-Policy');
  meta.setAttribute('content', WEB_IMAGE_POLICY);
  meta.setAttribute(POLICY_MARKER, '');
  doc.head.prepend(meta);
}

/** Applies the stored preference to the document; call once before the app is shown. */
export function installWebImagePolicy(): void {
  if (!isWebImagesEnabled()) enforceWebImagePolicy();
}

export function setWebImagesEnabled(enabled: boolean): void {
  webImagesState = enabled;
  if (!enabled) enforceWebImagePolicy();
}

export function isWebImagesEnabled(): boolean {
  if (webImagesState === null) webImagesState = readStoredPreference();
  return webImagesState;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', sol: '/', bsol: '\\', Tab: '\t', NewLine: '\n',
  period: '.', num: '#', quest: '?', excl: '!', lpar: '(', rpar: ')', nbsp: '\u00a0',
};

/** Decodes the character references an HTML attribute value may contain. */
export function decodeCharacterReferences(value: string): string {
  return value.replace(/&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|([A-Za-z][A-Za-z0-9]*));?/g, (full, hex, dec, name) => {
    const code = hex !== undefined ? parseInt(hex, 16) : dec !== undefined ? parseInt(dec, 10) : NaN;
    if (!Number.isNaN(code)) {
      try { return String.fromCodePoint(code); } catch { return full; }
    }
    return NAMED_ENTITIES[name] ?? full;
  });
}

/**
 * Whether an image source would be fetched over the network. The value is
 * read the way a browser's URL parser reads it (surrounding control characters
 * and spaces dropped, tab / newline removed anywhere, `\` read as `/`), and
 * everything that is not a plain path, `data:`, `blob:` or a drive path counts
 * as a web address. This also covers `//host/x`, `https:/host/x`, `https:host/x`
 * and every other scheme.
 */
export function isWebImageUrl(src: string | null | undefined): boolean {
  if (!src) return false;
  // eslint-disable-next-line no-control-regex
  const value = src.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').replace(/[\t\n\r]/g, '');
  if (!value) return false;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(value);
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (name.length === 1) return false; // drive letter
    if (name === 'data' || name === 'blob') return false;
    if (name === 'file') return /^file:[/\\]{2}(?!(?:localhost)?[/\\])[^/\\]/i.test(value); // only a file on another host
    return true;
  }
  const slashed = value.replace(/\\/g, '/');
  return slashed.startsWith('//');
}

const MAX_LABEL_CHARS = 56;

const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const escapeAttr = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A self-contained SVG data URI that displays `url`; it never triggers a request. */
export function webImagePlaceholderSrc(url: string): string {
  const clean = url.trim();
  const label = clean.length > MAX_LABEL_CHARS ? `${clean.slice(0, MAX_LABEL_CHARS - 1)}…` : clean;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="56" viewBox="0 0 420 56">' +
    '<rect x="1" y="1" width="418" height="54" rx="6" fill="#f3f4f6" stroke="#9ca3af" stroke-dasharray="4 3"/>' +
    `<text x="14" y="33" font-family="sans-serif" font-size="13" fill="#374151">${escapeXml(label)}</text>` +
    '</svg>';
  // Also escape the characters Markdown and HTML treat specially in a link target.
  const encoded = encodeURIComponent(svg).replace(/[()']/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `data:image/svg+xml;charset=utf-8,${encoded}`;
}

/**
 * Placeholder for the Markdown level: a small static PNG (a plain frame). The
 * Markdown renderer only accepts gif/png/jpeg/webp data addresses in images, so
 * the SVG placeholder used for HTML would be shown as plain text there.
 */
export const WEB_IMAGE_MARKDOWN_PLACEHOLDER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAAAwCAIAAAAZy+Y5AAAAb0lEQVR42u3RQQ0AIBADwfOvgR8CEAfhfegok2wNdGrMpeDqbZ+ryAADFmABFmABFmABBizAAizAAizAAgzYF4AFWIAFWIAFWIABC7AAC7AAC7AAAxZgARZgARZgAQYMGLAAC7AAC7AAC/BfwAquAZ4HaklYZybVAAAAAElFTkSuQmCC';

/** True when a srcset value lists at least one web candidate. */
const srcsetHasWebCandidate = (srcset: string): boolean =>
  srcset.split(',').some(candidate => isWebImageUrl(candidate.trim().split(/\s+/)[0]));

/** Applies the policy to an element that is about to be shown. */
export function blockWebImageElement(img: Element): void {
  if (isWebImagesEnabled()) return;
  const srcset = img.getAttribute('srcset');
  if (srcset && srcsetHasWebCandidate(srcset)) {
    img.setAttribute('data-original-srcset', srcset);
    img.removeAttribute('srcset');
  }
  const src = img.getAttribute('src');
  if (!isWebImageUrl(src)) return;
  if (!img.getAttribute('data-original-src')) img.setAttribute('data-original-src', src!);
  if (!img.getAttribute('title')) img.setAttribute('title', src!.trim());
  img.setAttribute('src', webImagePlaceholderSrc(src!));
}

const TAG_RE = /<(img|source)\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Applies the policy to an HTML string (`<img>` and `<source>` tags, any quoting or case). */
export function blockWebImagesInHtml(html: string): string {
  if (isWebImagesEnabled() || !/<(?:img|source)\b/i.test(html)) return html;
  return html.replace(TAG_RE, (tag, name: string) => {
    const attrs: Array<{ full: string; key: string; value: string }> = [];
    const inner = tag.slice(1 + name.length);
    for (const m of inner.matchAll(ATTR_RE)) {
      attrs.push({ full: m[0], key: m[1].toLowerCase(), value: decodeCharacterReferences(m[2] ?? m[3] ?? m[4] ?? '') });
    }
    let out = tag;
    const hasOriginal = attrs.some(a => a.key === 'data-original-src');
    for (const a of attrs) {
      if (a.key === 'srcset' && srcsetHasWebCandidate(a.value)) {
        out = out.replace(a.full, `data-original-srcset="${escapeAttr(a.value)}"`);
      } else if (a.key === 'src' && isWebImageUrl(a.value)) {
        out = out.replace(a.full, `src="${webImagePlaceholderSrc(a.value)}"${hasOriginal ? '' : ` data-original-src="${escapeAttr(a.value)}"`}`);
      }
    }
    return out;
  });
}

const MD_IMAGE_RE = /(!\[[^\]]*\]\(\s*)(<[^>\n]*>|[^)\s]+)/g;
const MD_REF_IMAGE_RE = /!\[([^\]]*)\]\[([^\]]*)\]/g;

/**
 * Markdown for the in-app Marp preview: web image targets become the
 * static Markdown placeholder, raw `<img>` / `<source>` tags are treated like in HTML.
 * Never use the result for a file the user exports.
 */
export function blockWebImagesInMarkdown(markdown: string): string {
  if (isWebImagesEnabled()) return markdown;
  const unwrap = (dest: string) => decodeCharacterReferences(dest.startsWith('<') ? dest.slice(1, -1) : dest);
  let out = markdown.replace(MD_IMAGE_RE, (full, head: string, dest: string) =>
    isWebImageUrl(unwrap(dest)) ? `${head}${WEB_IMAGE_MARKDOWN_PLACEHOLDER}` : full);

  const imageRefs = new Set<string>();
  for (const m of out.matchAll(MD_REF_IMAGE_RE)) imageRefs.add((m[2] || m[1]).trim().toLowerCase());
  if (imageRefs.size > 0) {
    out = out.replace(/^([ ]{0,3}\[([^\]]+)\]:[ \t]*)(<[^>\n]*>|\S+)/gm, (full, head: string, id: string, dest: string) =>
      imageRefs.has(id.trim().toLowerCase()) && isWebImageUrl(unwrap(dest))
        ? `${head}${WEB_IMAGE_MARKDOWN_PLACEHOLDER}` : full);
  }
  return blockWebImagesInHtml(out);
}

/**
 * For a renderer that shows raw HTML as plain text (the live Marp preview):
 * an `<img>` tag already blocked by `blockWebImagesInHtml` is replaced by a
 * Markdown image with the static placeholder, so it is drawn as a frame
 * instead of being printed. Only tags that carry the blocking marker are touched.
 */
export function blockedImagesAsMarkdown(markdown: string): string {
  if (!/<img\b/i.test(markdown)) return markdown;
  return markdown.replace(TAG_RE, (tag, name: string) => {
    if (name.toLowerCase() !== 'img') return tag;
    const attrs = new Map<string, string>();
    for (const m of tag.slice(1 + name.length).matchAll(ATTR_RE)) {
      attrs.set(m[1].toLowerCase(), decodeCharacterReferences(m[2] ?? m[3] ?? m[4] ?? ''));
    }
    if (!attrs.has('data-original-src') || !/^data:image\/svg\+xml/i.test((attrs.get('src') ?? '').trim())) return tag;
    const alt = (attrs.get('alt') ?? '').replace(/[[\]\\\r\n]/g, ' ');
    return `![${alt}](${WEB_IMAGE_MARKDOWN_PLACEHOLDER})`;
  });
}

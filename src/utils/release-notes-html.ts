import DOMPurify from 'dompurify';
import { decodeSafeHtmlSource } from './safe-html';

// Release notes are written in Markdown and come either from the bundled
// changelog or from the update server, so they are rendered through a strict
// allowlist: formatting tags only, web links only, no styles. Images are kept
// only for the few GitHub-hosted addresses that release notes use for their
// screenshots.
const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'ul', 'ol', 'li', 'a',
  'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre', 'blockquote', 'span', 'div',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary', 'img',
];
const ALLOWED_ATTR = [
  'href', 'title', 'class', 'start', 'colspan', 'rowspan', 'align',
  'src', 'alt', 'width', 'height',
];
const WEB_LINK = /^https?:\/\//i;

// Hosts that may serve a screenshot inside release notes (https only).
const IMAGE_HOSTS = ['raw.githubusercontent.com', 'user-images.githubusercontent.com'];

/** The normalized address of an allowed notes image, or null when it is not allowed. */
export function allowedReleaseNotesImage(src: string | null): string | null {
  if (!src) return null;
  let url: URL;
  try {
    url = new URL(src.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  const fromGithub =
    IMAGE_HOSTS.includes(host) || (host === 'github.com' && url.pathname.startsWith('/user-attachments/'));
  return fromGithub ? url.href : null;
}

function keepOnlyAllowedImages(node: Element): void {
  if (node.tagName !== 'IMG') return;
  const src = allowedReleaseNotesImage(node.getAttribute('src'));
  if (!src) {
    node.remove();
    return;
  }
  node.setAttribute('src', src);
  node.setAttribute('referrerpolicy', 'no-referrer');
  node.setAttribute('loading', 'lazy');
}

// The markdown converter keeps a raw HTML block (such as a row of <img>) as an
// encoded placeholder for the editor. Notes have no editor, so the block is
// expanded here and then goes through the same allowlist as everything else.
// Every character class excludes the quotes and angle brackets, so each attempt stops at the
// next delimiter and a long run of unfinished tags cannot make the match slow.
const SAFE_HTML_BLOCK = /<div[^<>"']*data-safe-html-block=(["'])([^<>"']*)\1[^<>"']*>\s*<\/div>/gi;

export function sanitizeReleaseNotesHtml(rawHtml: string): string {
  const html = rawHtml.replace(SAFE_HTML_BLOCK, (_m, _q, encoded: string) => decodeSafeHtmlSource(encoded));
  DOMPurify.addHook('afterSanitizeAttributes', keepOnlyAllowedImages);
  try {
    return DOMPurify.sanitize(html, {
      ALLOWED_TAGS,
      ALLOWED_ATTR,
      ALLOWED_URI_REGEXP: WEB_LINK,
      // Plain values (sizes, spans), not addresses: exempt from the web-link check.
      ADD_URI_SAFE_ATTR: ['width', 'height', 'start', 'colspan', 'rowspan', 'align'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
    });
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes', keepOnlyAllowedImages);
  }
}

/**
 * Click inside rendered notes: a link never navigates the app window itself.
 * Returns the web address to hand to the app's external-link confirmation, or
 * null when the click was not on a web link.
 */
export function releaseNotesLinkFromClick(event: MouseEvent): string | null {
  const anchor = (event.target as Element | null)?.closest?.('a');
  if (!anchor) return null;
  event.preventDefault();
  const href = anchor.getAttribute('href');
  return href && WEB_LINK.test(href) ? href : null;
}

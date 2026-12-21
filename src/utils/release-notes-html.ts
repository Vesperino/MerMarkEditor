import DOMPurify from 'dompurify';

// Release notes are written in Markdown and come either from the bundled
// changelog or from the update server, so they are rendered through a strict
// allowlist: formatting tags only, web links only, no images, no styles.
const ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'ul', 'ol', 'li', 'a',
  'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre', 'blockquote', 'span', 'div',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'details', 'summary',
];
const ALLOWED_ATTR = ['href', 'title', 'class', 'id', 'start', 'colspan', 'rowspan', 'align'];
const WEB_LINK = /^https?:\/\//i;

export function sanitizeReleaseNotesHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOWED_URI_REGEXP: WEB_LINK,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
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

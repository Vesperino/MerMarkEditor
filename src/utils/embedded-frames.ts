/**
 * Embedding elements (`<iframe>`, `<object>`, `<embed>`, ...) and `<link>`
 * elements from rendered Markdown content.
 *
 * The app never loads such content: its policy allows frames only from the app
 * itself and `blob:`, and plugins not at all. A browser engine can still start a
 * network connection for a frame it then refuses to show (seen as TLS
 * handshakes to a foreign host on WebView2), so the elements are taken out of
 * the HTML before it reaches a document. A frame with an inline `srcdoc`, the
 * app's own address or a `blob:` address is removed as well: a deck has no use
 * for any of them, and an inline document can contain frames of its own.
 *
 * A `<link>` is taken out the same way, whatever its `rel`: `prefetch` and
 * `prerender` make the engine send a real request to the address even when the
 * page policy forbids the load, and a deck gets its styles from the theme, not
 * from a link. A `<noscript>` is taken out as well: whether its content is
 * markup or text depends on whether the parser runs scripts (the Present frame
 * has none, the preview page has), so the two readings of the same text could
 * disagree about what is inside it. A deck has no use for it: the exported file
 * runs in a browser with scripts, where it is never shown. The app's own page and the template around the deck have no
 * `<link>`, so only content is affected.
 *
 * The exported `.html` file keeps the deck as written; only the in-app
 * rendering uses these functions.
 */

const EMBEDDING_TAGS = ['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'fencedframe', 'link', 'noscript'];
const EMBEDDING_SELECTOR = EMBEDDING_TAGS.join(',');
/** A tag can only come out of the parser if its name follows a literal `<`. */
const EMBEDDING_TAG_START = new RegExp(`<(?:${EMBEDDING_TAGS.join('|')})`, 'i');
const MAX_PASSES = 4;

function removeEmbeddingElements(root: ParentNode): number {
  let removed = 0;
  root.querySelectorAll(EMBEDDING_SELECTOR).forEach(element => {
    element.remove();
    removed++;
  });
  // The content of a <template> is a separate fragment that selectors do not enter.
  root.querySelectorAll('template').forEach(template => {
    // A <template> inside <svg> is an ordinary foreign element and has no content fragment.
    if (template.content) removed += removeEmbeddingElements(template.content);
  });
  return removed;
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Removes the elements and checks the result by parsing it again: serializing a
 * tree and parsing the text can produce elements the first tree did not have,
 * so the output is only accepted once a pass finds nothing left to remove.
 * Exported so that the pass logic can be tested with a stand-in parser.
 */
export function cleanMarkup(
  html: string,
  parseAndRemove: (text: string) => { removed: number; text: string },
  maxPasses = MAX_PASSES,
): string {
  if (!EMBEDDING_TAG_START.test(html)) return html;
  let current = html;
  for (let pass = 0; pass < maxPasses; pass++) {
    const { removed, text } = parseAndRemove(current);
    if (removed === 0) return current;
    current = text;
  }
  // Not reached for real input; the text is shown as text rather than passed on.
  return escapeText(current);
}

/**
 * For markup that is inserted into an element of the page (`innerHTML`). It is
 * parsed as the content of a `<body>` in a document without scripting, which
 * reads at least every element the page itself would create.
 */
export function dropEmbeddedFramesFromFragment(html: string): string {
  return cleanMarkup(html, text => {
    const doc = new DOMParser().parseFromString(`<!DOCTYPE html><html><body>${text}`, 'text/html');
    return { removed: removeEmbeddingElements(doc), text: doc.body.innerHTML };
  });
}

/** For a complete document that is placed in a frame (`srcdoc`). */
export function dropEmbeddedFramesFromDocument(html: string): string {
  return cleanMarkup(html, text => {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    const removed = removeEmbeddingElements(doc);
    const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>` : '';
    return { removed, text: `${doctype}${doc.documentElement.outerHTML}` };
  });
}

/**
 * Mermaid diagrams in a rendered Marp deck.
 *
 * Marp turns a ```mermaid fence into a plain code block. The exported deck and
 * the Present frame have no scripts, so each diagram is drawn here, once, with
 * the app's Mermaid settings and put into the deck as a static `<svg>`. A
 * diagram that cannot be drawn keeps its code block.
 */
import { MERMAID_SECURITY_CONFIG, initializeDiagramEngine, recoverDiagramEngine } from './mermaid-config';
import { sanitizeDiagramSvg } from './diagram-styles';

const MERMAID_BLOCK = /<pre\b[^>]*>\s*<code class="language-mermaid">([\s\S]*?)<\/code>\s*<\/pre>/g;

/** Draws one diagram; returns the SVG text. */
export type DiagramRenderer = (id: string, code: string) => Promise<string>;

export const DECK_DIAGRAM_CSS = `.mermaid-diagram { display: flex; justify-content: center; margin: 0.5em 0; }
.mermaid-diagram svg { max-width: 100%; max-height: 560px; height: auto; }`;

const REMOVED_ELEMENTS = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base',
  'audio', 'video', 'source', 'track', 'portal', 'form', 'input', 'button', 'textarea', 'select',
  'set', 'animate', 'animatemotion', 'animatetransform', 'feimage',
]);
const URL_ATTRIBUTES = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'ping']);
const SAFE_DATA_IMAGE = /^data:image\/(?:png|gif|jpe?g|webp)[;,]/i;
const SAFE_LINK_SCHEME = /^(?:https?|mailto):/i;

const normalizeUrl = (value: string) => value.trim().replace(/[\u0000-\u0020]+/g, '');

function decodeCode(escaped: string): string {
  return escaped
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Last check before a diagram is written into a file: nothing that runs,
 * nothing that loads from outside. Links to http(s)/mailto stay as links.
 */
export function stripActiveSvgContent(root: ParentNode): void {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    const tag = el.tagName.toLowerCase();
    if (REMOVED_ELEMENTS.has(tag)) { el.remove(); continue; }
    const isImage = tag === 'img' || tag === 'image';
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on') || name === 'srcset') { el.removeAttribute(attr.name); continue; }
      if (!URL_ATTRIBUTES.has(name)) continue;
      const value = normalizeUrl(attr.value);
      const keep = value.startsWith('#')
        || (tag === 'a' && SAFE_LINK_SCHEME.test(value))
        || (isImage && SAFE_DATA_IMAGE.test(value));
      if (!keep) el.removeAttribute(attr.name);
    }
    // an image that lost its address has nothing to show
    if (isImage && !el.getAttribute('src') && !el.getAttribute('href') && !el.getAttribute('xlink:href')) el.remove();
  }
}

// Mermaid sizes label boxes before the browser lays the text out, so wrapped
// labels can be clipped; the diagram is measured once in the page and fixed.
function fitToContent(svg: SVGSVGElement): void {
  try {
    for (const fo of Array.from(svg.querySelectorAll<SVGForeignObjectElement>('foreignObject'))) {
      const inner = fo.firstElementChild as HTMLElement | null;
      if (!inner) continue;
      const declared = parseFloat(fo.getAttribute('height') ?? '0');
      if (inner.scrollHeight > declared + 1) fo.setAttribute('height', String(inner.scrollHeight + 2));
    }
    const box = svg.getBBox();
    if (box.width > 0 && box.height > 0) {
      const pad = 8;
      svg.setAttribute('viewBox', `${box.x - pad} ${box.y - pad} ${box.width + pad * 2} ${box.height + pad * 2}`);
    }
  } catch {
    // measuring is not available everywhere; the diagram is still usable
  }
}

/** Sanitized, static markup for one rendered diagram. */
export function staticDiagramMarkup(svgText: string): string {
  const fragment = sanitizeDiagramSvg(svgText);
  stripActiveSvgContent(fragment);
  const holder = document.createElement('div');
  holder.appendChild(fragment);
  const svg = holder.querySelector('svg');
  if (!svg) throw new Error('The diagram has no SVG');
  if (document.body && typeof (svg as SVGSVGElement).getBBox === 'function') {
    holder.style.cssText = 'position:fixed;left:-10000px;top:0;width:1200px;visibility:hidden;pointer-events:none';
    document.body.appendChild(holder);
    try { fitToContent(svg as SVGSVGElement); } finally { holder.remove(); }
  }
  return `<div class="mermaid-diagram">${holder.innerHTML}</div>`;
}

let elkRegistered = false;
let counter = 0;

/** The renderer used by the app: its own Mermaid settings, light theme, strict security. */
export const renderDiagramWithMermaid: DiagramRenderer = async (id, code) => {
  const mermaid = (await import('mermaid')).default;
  if (!elkRegistered) {
    const elk = (await import('@mermaid-js/layout-elk')).default;
    mermaid.registerLayoutLoaders(elk);
    elkRegistered = true;
  }
  initializeDiagramEngine(mermaid, { startOnLoad: false, theme: 'base', ...MERMAID_SECURITY_CONFIG });
  try {
    return (await mermaid.render(id, code)).svg;
  } catch (e) {
    recoverDiagramEngine(mermaid);
    document.getElementById(`d${id}`)?.remove();
    throw e;
  }
};

export function hasDeckDiagrams(html: string): boolean {
  return html.includes('class="language-mermaid"');
}

/** Replaces each mermaid code block of a rendered deck by its diagram. */
export async function renderDeckDiagrams(html: string, render: DiagramRenderer = renderDiagramWithMermaid): Promise<string> {
  if (!hasDeckDiagrams(html)) return html;
  const blocks = Array.from(html.matchAll(MERMAID_BLOCK));
  const replacements = new Map<number, string>();
  for (const block of blocks) {
    const code = decodeCode(block[1])
      .replace(/__BR__/g, '<br/>')
      .replace(/\\n/g, '<br/>');
    try {
      const id = `mermaid-deck-${Date.now().toString(36)}-${counter++}`;
      replacements.set(block.index!, staticDiagramMarkup(await render(id, code)));
    } catch {
      // keep the code block for this one
    }
  }
  if (replacements.size === 0) return html;
  return html.replace(MERMAID_BLOCK, (match, _code, offset: number) => replacements.get(offset) ?? match);
}

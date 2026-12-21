/**
 * Address of the link a click landed on, or null when it was not on a link.
 * Links drawn inside a diagram are SVG anchors; Mermaid writes their address
 * as `xlink:href`, plain HTML links use `href`.
 */
export function linkHrefFromTarget(target: EventTarget | null): { link: Element; href: string | null } | null {
  const link = target instanceof Element ? target.closest('a') : null;
  if (!link) return null;
  return { link, href: link.getAttribute('href') ?? link.getAttribute('xlink:href') };
}

/** Name of the DOM event a diagram uses to hand a clicked link to the editor. */
export const DIAGRAM_LINK_EVENT = 'diagram-link';

import { Node, mergeAttributes } from '@tiptap/core';
import { ANCHOR_ID_ATTR, ANCHOR_NAME_ATTR, isValidAnchorName } from '../utils/anchor-target';

/**
 * `<a id="x"></a>` / `<a name="x"></a>`: an empty, invisible link target.
 * Only the empty form is a target node; an anchor wrapping text still parses
 * as plain text, as before. The value stays in data-* attributes (see
 * utils/anchor-target.ts) and is written back as the original id/name.
 */
export const AnchorTarget = Node.create({
  name: 'anchorTarget',
  group: 'inline',
  inline: true,
  atom: true,

  addAttributes() {
    const attribute = (dataAttribute: string) => ({
      default: null,
      parseHTML: (element: HTMLElement) => {
        const value = element.getAttribute(dataAttribute);
        return isValidAnchorName(value) ? value : null;
      },
      renderHTML: (attributes: Record<string, unknown>) => {
        const value = attributes[dataAttribute === ANCHOR_ID_ATTR ? 'anchorId' : 'anchorName'];
        return isValidAnchorName(value as string) ? { [dataAttribute]: value as string } : {};
      },
    });
    return {
      anchorId: attribute(ANCHOR_ID_ATTR),
      anchorName: attribute(ANCHOR_NAME_ATTR),
    };
  },

  parseHTML() {
    const emptyTarget = (element: HTMLElement | string) =>
      typeof element !== 'string' && element.childNodes.length === 0
      && (isValidAnchorName(element.getAttribute(ANCHOR_ID_ATTR)) || isValidAnchorName(element.getAttribute(ANCHOR_NAME_ATTR)))
        ? null
        : false;
    return [
      { tag: `a[${ANCHOR_ID_ATTR}]`, getAttrs: emptyTarget },
      { tag: `a[${ANCHOR_NAME_ATTR}]`, getAttrs: emptyTarget },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return ['a', mergeAttributes(HTMLAttributes, { class: 'md-anchor' })];
  },
});

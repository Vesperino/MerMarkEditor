import { describe, expect, it } from 'vitest';
import { linkHrefFromTarget } from '../../utils/diagram-links';

describe('links drawn in diagrams', () => {
  it('reads the address of an SVG link written as xlink:href', () => {
    document.body.innerHTML = '<svg><a xlink:href="https://example.com/x"><text id="label">Open</text></a></svg>';
    const hit = linkHrefFromTarget(document.getElementById('label'));
    expect(hit?.href).toBe('https://example.com/x');
  });

  it('reads the address of a plain link', () => {
    document.body.innerHTML = '<a href="notes.md"><span id="label">Notes</span></a>';
    expect(linkHrefFromTarget(document.getElementById('label'))?.href).toBe('notes.md');
  });

  it('ignores clicks that are not on a link', () => {
    document.body.innerHTML = '<svg><text id="label">Plain</text></svg>';
    expect(linkHrefFromTarget(document.getElementById('label'))).toBeNull();
    expect(linkHrefFromTarget(null)).toBeNull();
  });
});

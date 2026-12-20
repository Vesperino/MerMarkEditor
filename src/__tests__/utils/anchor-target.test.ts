import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { AnchorTarget } from '../../extensions/AnchorTargetExtension';
import { markdownToHtml, htmlToMarkdown } from '../../utils/markdown-converter';
import { sourcePreservingMarkdown } from '../../utils/source-preserving-markdown';
import { VISUAL_PARSE_OPTIONS } from '../../utils/visual-html';
import { sanitizeSafeHtml } from '../../utils/safe-html';
import {
  anchorHtmlToMarkdown,
  anchorTargetsToExportIds,
  findAnchorElement,
  isValidAnchorName,
  markdownDefinesAnchor,
  withAnchorsProtected,
} from '../../utils/anchor-target';

const fixture = readFileSync('src/__tests__/fixtures/custom-anchors.md', 'utf8').replace(/\r\n?/g, '\n');

const makeEditor = (markdown: string) =>
  new Editor({
    extensions: [StarterKit, AnchorTarget],
    content: markdownToHtml(markdown),
    parseOptions: VISUAL_PARSE_OPTIONS,
  });

describe('isValidAnchorName', () => {
  it.each(['part-01', 'Section_1', 'a.b:c', '概要', 'x'.repeat(128)])('accepts %j', (value) => {
    expect(isValidAnchorName(value)).toBe(true);
  });

  it.each(['', ' ', 'a b', 'a"b', "a'b", 'a<b', 'a>b', 'a&b', 'a`b', 'a=b', 'a\\b', 'a\nb', 'a\u0000b', 'x'.repeat(129), null, undefined])(
    'rejects %j',
    (value) => {
      expect(isValidAnchorName(value as string)).toBe(false);
    },
  );
});

describe('sanitizer', () => {
  it('moves a valid id/name of <a> into data attributes and never keeps a real id/name', () => {
    const out = sanitizeSafeHtml('<a id="part-01" name="old"></a>');
    expect(out).toContain('data-anchor-id="part-01"');
    expect(out).toContain('data-anchor-name="old"');
    expect(out).not.toMatch(/\sid=/);
    expect(out).not.toMatch(/\sname=/);
  });

  it.each(['app', 'cookie', 'location', '__proto__'])('keeps DOM-clobbering value %j out of id/name', (value) => {
    const out = markdownToHtml(`<a id="${value}"></a>\n\n<a name="${value}"></a>`);
    expect(out).not.toMatch(/\sid="/);
    expect(out).not.toMatch(/\sname="/);
  });

  it('drops invalid ids instead of passing them on', () => {
    const out = sanitizeSafeHtml('<a id="a b"></a><a id="x&quot;y"></a>');
    expect(out).not.toContain('data-anchor');
  });

  it('does not let an anchor id escape the attribute', () => {
    const out = markdownToHtml('<a id=\'x" onclick="alert(1)\'></a>');
    expect(out).not.toContain('onclick');
  });
});

describe('Markdown round trip', () => {
  it('turns an empty <a id> into an anchor node and back, without losing it', () => {
    const html = markdownToHtml('<a id="part-01"></a>\n\n## Section 1');
    expect(html).toContain('data-anchor-id="part-01"');

    const editor = makeEditor('<a id="part-01"></a>\n\n## Section 1');
    try {
      expect(editor.getHTML()).toContain('data-anchor-id="part-01"');
      expect(htmlToMarkdown(editor.getHTML())).toContain('<a id="part-01"></a>');
    } finally {
      editor.destroy();
    }
  });

  it('keeps <a name> and inline anchors', () => {
    const editor = makeEditor('text <a name="x"></a>more');
    try {
      expect(htmlToMarkdown(editor.getHTML())).toBe('text <a name="x"></a>more');
    } finally {
      editor.destroy();
    }
  });

  it('keeps an anchor placed inside a heading, and the heading slug unchanged', () => {
    const html = markdownToHtml('## <a id="in-heading"></a>Title');
    expect(html).toContain('id="title"');
    const editor = makeEditor('## <a id="in-heading"></a>Title');
    try {
      expect(htmlToMarkdown(editor.getHTML())).toContain('## <a id="in-heading"></a>Title');
    } finally {
      editor.destroy();
    }
  });

  it('keeps id and name of one element together', () => {
    const editor = makeEditor('<a id="a" name="b"></a>');
    try {
      expect(htmlToMarkdown(editor.getHTML())).toBe('<a id="a" name="b"></a>');
    } finally {
      editor.destroy();
    }
  });

  it('does not turn a link into an anchor', () => {
    const editor = makeEditor('[go](#part-01) and <a id="x" href="https://example.com">site</a>');
    try {
      expect(editor.getHTML()).not.toContain('md-anchor');
      expect(htmlToMarkdown(editor.getHTML())).toContain('[site](https://example.com)');
    } finally {
      editor.destroy();
    }
  });

  it('keeps anchors inside list items and table cells', () => {
    const list = makeEditor('- <a id="in-list"></a>item');
    const table = makeEditor('| A |\n| --- |\n| <a id="in-cell"></a>cell |');
    try {
      expect(htmlToMarkdown(list.getHTML())).toContain('<a id="in-list"></a>');
      expect(htmlToMarkdown(table.getHTML())).toContain('<a id="in-cell"></a>');
    } finally {
      list.destroy();
      table.destroy();
    }
  });

  it('saves the issue example unchanged when the user edits something else', () => {
    const editor = makeEditor(fixture);
    try {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertContent(' more');
      const saved = sourcePreservingMarkdown(editor.getHTML(), fixture);
      expect(saved).toContain('<a id="part-01"></a>');
      expect(saved).toContain('<a id="part-02"></a>');
      expect(saved).toContain('<a name="legacy-name"></a>');
      expect(saved).toContain('[Section 1](#part-01)');
      expect(saved).not.toContain('<a></a>');
    } finally {
      editor.destroy();
    }
  });

  it('returns the issue example untouched when nothing changed', () => {
    const editor = makeEditor(fixture);
    try {
      expect(sourcePreservingMarkdown(editor.getHTML(), fixture)).toBe(fixture);
    } finally {
      editor.destroy();
    }
  });
});

describe('helpers', () => {
  it('findAnchorElement compares plain strings and ignores real ids', () => {
    document.body.innerHTML =
      '<div id="app"></div><a data-anchor-id="part-01"></a><a data-anchor-name="legacy"></a>';
    expect(findAnchorElement(document.body, 'part-01')?.getAttribute('data-anchor-id')).toBe('part-01');
    expect(findAnchorElement(document.body, 'legacy')?.getAttribute('data-anchor-name')).toBe('legacy');
    expect(findAnchorElement(document.body, 'app')).toBeNull();
    expect(findAnchorElement(document.body, 'PART-01')).toBeNull();
    expect(findAnchorElement(document.body, 'a"],[id')).toBeNull();
  });

  it('anchorHtmlToMarkdown drops anchors whose value is no longer valid', () => {
    expect(anchorHtmlToMarkdown('<a data-anchor-id="a b"></a>')).toBe('');
    expect(anchorHtmlToMarkdown('<a data-anchor-id="ok" class="md-anchor"></a>')).toBe('<a id="ok"></a>');
  });

  it('withAnchorsProtected shields anchors from a tag-stripping conversion', () => {
    const out = withAnchorsProtected('<b>x</b><a data-anchor-id="k"></a>', html => html.replace(/<[^>]+>/g, ''));
    expect(out).toBe('x<a id="k"></a>');
  });

  it('anchorTargetsToExportIds produces real ids for standalone print documents', () => {
    expect(anchorTargetsToExportIds('<p><a data-anchor-id="part-01" class="md-anchor"></a></p>'))
      .toBe('<p><a id="part-01" class="md-anchor"></a></p>');
    expect(anchorTargetsToExportIds('<a data-anchor-name="n"></a>')).toBe('<a name="n"></a>');
  });

  it('markdownDefinesAnchor finds id and name definitions only', () => {
    expect(markdownDefinesAnchor('x <a id="part-01"></a>', 'part-01')).toBe(true);
    expect(markdownDefinesAnchor("<a name='part-01'></a>", 'part-01')).toBe(true);
    expect(markdownDefinesAnchor('[a](#part-01)', 'part-01')).toBe(false);
    expect(markdownDefinesAnchor('<a id="part-011"></a>', 'part-01')).toBe(false);
    expect(markdownDefinesAnchor('<a id="a.c"></a>', 'abc')).toBe(false);
  });
});

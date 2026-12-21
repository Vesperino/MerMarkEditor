import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({ readFile: vi.fn(), stat: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => fs);

import { inlineMarkdownImages, isNetworkImagePath, resolveEditorImages, resolveImageLink } from '../../utils/image-resolver';

const PNG = new Uint8Array([1, 2, 3]);

beforeEach(() => {
  vi.clearAllMocks();
  fs.readFile.mockResolvedValue(PNG);
  fs.stat.mockResolvedValue({ isFile: true, size: PNG.length });
  URL.createObjectURL = vi.fn(() => 'blob:resolved');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

// Every spelling that starts with two separators, once trimmed and normalised.
const NETWORK_SOURCES = [
  '//server/share/a.png',
  '\\\\server\\share\\a.png',
  '/\\server/share/a.png',
  '\\/server/share/a.png',
  '  \\\\server\\share\\a.png',
  '///server/share/a.png',
];

function editorWith(src: string): { container: HTMLElement; img: HTMLImageElement } {
  const container = document.createElement('div');
  container.innerHTML = '<img class="editor-image">';
  const img = container.querySelector('img')!;
  img.setAttribute('src', src);
  return { container, img };
}

describe('isNetworkImagePath', () => {
  it.each(NETWORK_SOURCES)('is true for %j', (src) => {
    expect(isNetworkImagePath(src)).toBe(true);
  });

  it.each(['a.png', './a.png', '../a.png', '/abs/a.png', '\\abs\\a.png', 'C:\\img\\a.png', 'img//a.png', 'a\\\\b.png', ''])(
    'is false for %j',
    (src) => {
      expect(isNetworkImagePath(src)).toBe(false);
    },
  );
});

describe('image paths on another computer are not read', () => {
  it.each(NETWORK_SOURCES)('resolveEditorImages leaves %j unresolved', async (src) => {
    const { container, img } = editorWith(src);
    await resolveEditorImages(container, 'C:/docs');
    await resolveEditorImages(container);
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(fs.stat).not.toHaveBeenCalled();
    expect(img.getAttribute('src')).toBe(src);
  });

  it.each(NETWORK_SOURCES.filter(s => !/\s/.test(s) && !s.includes('\\')))('inlineMarkdownImages leaves %j unresolved', async (src) => {
    const markdown = `![x](${src})`;
    expect(await inlineMarkdownImages(markdown, 'C:/docs')).toBe(markdown);
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(fs.stat).not.toHaveBeenCalled();
  });

  it('inlineMarkdownImages refuses a backslash-spelled network path', async () => {
    const markdown = '![x](\\\\server\\share\\a.png)';
    expect(await inlineMarkdownImages(markdown, 'C:/docs')).toBe(markdown);
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each(['\\\\server\\share\\a.png', '//server/share/a.png'.replace(/\//g, '\\'), '/\\server/a.png', '%5C%5Cserver%5Cshare%5Ca.png', '%2F%2Fserver%2Fa.png'])(
    'resolveImageLink gives an unresolved local image for %j',
    (href) => {
      expect(resolveImageLink(href, 'C:\\docs\\note.md')).toEqual({ src: '', localFile: true });
      expect(fs.readFile).not.toHaveBeenCalled();
    },
  );

  it('resolveImageLink still treats //host/a.png as a web image, not a file read', () => {
    expect(resolveImageLink('//cdn.example.com/z.gif')).toEqual({ src: 'https://cdn.example.com/z.gif', localFile: false });
  });
});

describe('relative paths keep working', () => {
  it('reads a relative image of a document that lies on a network share', async () => {
    const { container, img } = editorWith('pics/a.png');
    await resolveEditorImages(container, '\\\\server\\share\\notes');
    expect(fs.readFile).toHaveBeenCalledWith('//server/share/notes/pics/a.png');
    expect(img.getAttribute('src')).toBe('blob:resolved');
  });

  it('inlines a relative image next to a document on a network share', async () => {
    const result = await inlineMarkdownImages('![x](pics/b.png)', '//server/share/notes');
    expect(fs.readFile).toHaveBeenCalledWith('//server/share/notes/pics/b.png');
    expect(result).toMatch(/^!\[x\]\(data:image\/png;base64,/);
  });

  it('resolves an image link relative to a share document', () => {
    expect(resolveImageLink('pics/c.png', '\\\\server\\share\\notes\\n.md')).toEqual({ src: '//server/share/notes/pics/c.png', localFile: true });
  });

  it('reads single-separator absolute paths and drive paths', async () => {
    for (const src of ['/abs/d.png', 'C:\\img\\e.png', 'D:/img/f.png']) {
      const { container } = editorWith(src);
      await resolveEditorImages(container, 'C:/docs');
    }
    expect(fs.readFile).toHaveBeenCalledTimes(3);
  });
});

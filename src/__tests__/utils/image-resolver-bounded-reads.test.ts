import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({ readFile: vi.fn(), stat: vi.fn() }));
vi.mock('@tauri-apps/plugin-fs', () => fs);

import { fileToBlobUrl, inlineMarkdownImages, MAX_LOCAL_IMAGE_BYTES, resolveEditorImages } from '../../utils/image-resolver';

const PNG = new Uint8Array([1, 2, 3]);

beforeEach(() => {
  vi.clearAllMocks();
  fs.readFile.mockResolvedValue(PNG);
  fs.stat.mockResolvedValue({ isFile: true, size: PNG.length });
  URL.createObjectURL = vi.fn(() => 'blob:resolved');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('local image reads are bounded', () => {
  it('caps at 50 MB', () => {
    expect(MAX_LOCAL_IMAGE_BYTES).toBe(50 * 1024 * 1024);
  });

  it('checks the file with stat before reading it', async () => {
    const order: string[] = [];
    fs.stat.mockImplementation(async () => { order.push('stat'); return { isFile: true, size: 3 }; });
    fs.readFile.mockImplementation(async () => { order.push('read'); return PNG; });
    await fileToBlobUrl('/imgs/limit-ok.png');
    expect(order).toEqual(['stat', 'read']);
  });

  it('accepts a file exactly at the cap', async () => {
    fs.stat.mockResolvedValue({ isFile: true, size: MAX_LOCAL_IMAGE_BYTES });
    await expect(fileToBlobUrl('/imgs/at-cap.png')).resolves.toBe('blob:resolved');
  });

  it('does not read a file above the cap', async () => {
    fs.stat.mockResolvedValue({ isFile: true, size: MAX_LOCAL_IMAGE_BYTES + 1 });
    await expect(fileToBlobUrl('/imgs/huge.png')).rejects.toThrow();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it.each(['/dev/zero.png', '/run/fifo.png', '/imgs/folder.png'])('does not read a non-regular file (%s)', async (path) => {
    fs.stat.mockResolvedValue({ isFile: false, size: 0 });
    await expect(fileToBlobUrl(path)).rejects.toThrow();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it('does not read when stat fails', async () => {
    fs.stat.mockRejectedValue(new Error('forbidden path'));
    await expect(fileToBlobUrl('/imgs/gone.png')).rejects.toThrow();
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it('leaves an oversized editor image unresolved without a crash', async () => {
    fs.stat.mockResolvedValue({ isFile: true, size: MAX_LOCAL_IMAGE_BYTES + 1 });
    const container = document.createElement('div');
    container.innerHTML = '<img class="editor-image" src="/imgs/editor-huge.png">';
    await expect(resolveEditorImages(container)).resolves.toBeUndefined();
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(container.querySelector('img')!.getAttribute('src')).toBe('/imgs/editor-huge.png');
  });

  it('leaves a non-regular Marp image path in the Markdown without a crash', async () => {
    fs.stat.mockResolvedValue({ isFile: false, size: 0 });
    const markdown = '![x](/run/pipe-marp.png)';
    expect(await inlineMarkdownImages(markdown)).toBe(markdown);
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it('still inlines a normal image for Marp', async () => {
    const result = await inlineMarkdownImages('![x](/imgs/marp-ok.png)');
    expect(result).toMatch(/^!\[x\]\(data:image\/png;base64,AQID\)$/);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { inlineBlobImages } from '../../utils/image-resolver';

describe('inlineBlobImages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('embeds each blob once and leaves other sources and Markdown paths alone', async () => {
    const doc = new DOMParser().parseFromString(`
      <img src="blob:chart" data-original-src="figures/chart.jpg">
      <img src="blob:chart">
      <img src="https://example.com/photo.png">
      <img src="data:image/png;base64,AQID">
      <img src="missing.png">
    `, 'text/html');
    const fetchImage = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'Content-Type': 'image/jpeg' } }),
    );
    vi.stubGlobal('fetch', fetchImage);

    await inlineBlobImages(doc);

    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(fetchImage).toHaveBeenCalledWith('blob:chart');
    expect(doc.images[0].hasAttribute('data-original-src')).toBe(false);
    expect(Array.from(doc.images, img => img.getAttribute('src'))).toEqual([
      'data:image/jpeg;base64,/9j/', 'data:image/jpeg;base64,/9j/',
      'https://example.com/photo.png', 'data:image/png;base64,AQID', 'missing.png',
    ]);
  });

  it('keeps printing the remaining images if a blob was revoked', async () => {
    const doc = new DOMParser().parseFromString('<img src="blob:gone"><img src="blob:ok">', 'text/html');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })));

    await inlineBlobImages(doc);

    expect(doc.images[0].src).toBe('blob:gone');
    expect(doc.images[1].src).toBe('data:image/png;base64,AQID');
  });

  it('falls back to the extension, then image/png, when the blob has no type', async () => {
    const doc = new DOMParser().parseFromString(
      '<img src="blob:a" data-original-src="x/pic.jpg"><img src="blob:b">', 'text/html');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]))));

    await inlineBlobImages(doc);

    expect(doc.images[0].src).toBe('data:image/jpeg;base64,AQID');
    expect(doc.images[1].src).toBe('data:image/png;base64,AQID');
  });

  it('fetches at most 4 blobs at a time', async () => {
    const doc = new DOMParser().parseFromString(
      Array.from({ length: 10 }, (_, i) => `<img src="blob:n${i}">`).join(''), 'text/html');
    let active = 0;
    let peak = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 5));
      active--;
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
    }));

    await inlineBlobImages(doc);

    expect(peak).toBe(4);
    expect(Array.from(doc.images).every(img => img.src.startsWith('data:image/png;base64,'))).toBe(true);
  });
});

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
    expect(doc.images[0].dataset.originalSrc).toBe('figures/chart.jpg');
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
});

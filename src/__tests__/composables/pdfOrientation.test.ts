import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const invoke = vi.fn(async () => undefined);
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => (invoke as (...a: unknown[]) => unknown)(...args) }));
vi.mock('../../utils/paged-media', () => ({
  paginate: vi.fn(async () => []),
  serializePaged: vi.fn(() => '<html>paged</html>'),
}));
vi.mock('../../utils/image-resolver', () => ({ inlineBlobImages: vi.fn(async () => undefined) }));

import {
  buildPrintDocument,
  loadPdfSettings,
  savePdfSettings,
  printDocument,
  pageSizeCss,
  pageOrientation,
  isPageOrientationSupported,
  PDF_SETTINGS_DEFAULTS,
  PDF_SETTINGS_STORAGE_KEY,
  type PdfSettings,
} from '../../composables/usePdfExport';

const settings = (over: Partial<PdfSettings> = {}): PdfSettings => ({ ...PDF_SETTINGS_DEFAULTS, typographySource: 'legacy', ...over });

beforeEach(() => {
  localStorage.clear();
  invoke.mockClear();
});

describe('PDF page orientation', () => {
  it('is portrait by default', () => {
    expect(PDF_SETTINGS_DEFAULTS.orientation).toBe('portrait');
    expect(loadPdfSettings().orientation).toBe('portrait');
    const html = buildPrintDocument('<p>x</p>', settings(), '');
    expect(html).toMatch(/@page \{\s*size: A4;/);
    expect(html).not.toContain('landscape');
  });

  it.each(['A4', 'Letter', 'A3'] as const)('writes "%s landscape" into @page for landscape', (pageSize) => {
    const html = buildPrintDocument('<p>x</p>', settings({ pageSize, orientation: 'landscape' }), '');
    const css = pageSize === 'Letter' ? 'letter landscape' : `${pageSize} landscape`;
    expect(html).toContain(`size: ${css};`);
    expect(pageSizeCss({ pageSize, orientation: 'landscape' })).toBe(css);
  });

  it('keeps the margins and margin boxes next to the landscape size', () => {
    const html = buildPrintDocument('<p>x</p>', settings({ orientation: 'landscape', margins: 'wide' }), '', { title: 'Doc' });
    const rule = html.match(/@page \{[\s\S]*?\n\}/)![0];
    expect(rule).toContain('size: A4 landscape;');
    expect(rule).toContain('margin: 25mm');
    expect(rule).toContain('@bottom-');
  });

  it('is saved and loaded with the other PDF settings', () => {
    savePdfSettings(settings({ orientation: 'landscape' }));
    expect(JSON.parse(localStorage.getItem(PDF_SETTINGS_STORAGE_KEY)!).orientation).toBe('landscape');
    expect(loadPdfSettings().orientation).toBe('landscape');
  });

  it('falls back to portrait for settings saved before the option existed and for unknown values', () => {
    const { orientation: _drop, ...legacy } = PDF_SETTINGS_DEFAULTS;
    localStorage.setItem(PDF_SETTINGS_STORAGE_KEY, JSON.stringify({ ...legacy, pageSize: 'Letter' }));
    expect(loadPdfSettings().orientation).toBe('portrait');
    localStorage.setItem(PDF_SETTINGS_STORAGE_KEY, JSON.stringify({ ...legacy, orientation: 'sideways' }));
    expect(loadPdfSettings().orientation).toBe('portrait');
    expect(pageSizeCss({ pageSize: 'A4', orientation: 'sideways' as never })).toBe('A4');
  });

  it('is sent to print_document with the paper size (portrait)', async () => {
    await printDocument('<html></html>', settings({ pageSize: 'Letter' }), {});
    expect(invoke).toHaveBeenCalledWith('print_document', { html: '<html>paged</html>', pageSize: 'Letter', orientation: 'portrait' });
  });

  it('is sent to print_document with the paper size (landscape)', async () => {
    await printDocument('<html></html>', settings({ pageSize: 'A3', orientation: 'landscape' }), {});
    expect(invoke).toHaveBeenCalledWith('print_document', { html: '<html>paged</html>', pageSize: 'A3', orientation: 'landscape' });
  });

  it('never sends an unknown orientation', async () => {
    await printDocument('<html></html>', settings({ orientation: 'diagonal' as never }), {});
    expect(invoke).toHaveBeenCalledWith('print_document', expect.objectContaining({ orientation: 'portrait' }));
  });
});

describe('PDF page orientation per platform', () => {
  afterEach(() => vi.restoreAllMocks());
  const onPlatform = (platform: string) => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);

  it.each(['Win32', 'Linux x86_64'])('is offered and honoured on %s', async platform => {
    onPlatform(platform);
    expect(isPageOrientationSupported()).toBe(true);
    expect(pageOrientation({ orientation: 'landscape' })).toBe('landscape');
    expect(buildPrintDocument('<p>x</p>', settings({ orientation: 'landscape' }), '')).toMatch(/@page \{\s*size: A4 landscape;/);
    await printDocument('<html></html>', settings({ orientation: 'landscape' }), {});
    expect(invoke).toHaveBeenCalledWith('print_document', expect.objectContaining({ orientation: 'landscape' }));
  });

  it.each(['MacIntel', 'MacARM'])('is not offered and always portrait on %s, even when saved as landscape', async platform => {
    onPlatform(platform);
    expect(isPageOrientationSupported()).toBe(false);
    expect(pageOrientation({ orientation: 'landscape' })).toBe('portrait');
    const html = buildPrintDocument('<p>x</p>', settings({ orientation: 'landscape' }), '');
    expect(html).toMatch(/@page \{\s*size: A4;/);
    expect(html).not.toContain('landscape');
    await printDocument('<html></html>', settings({ pageSize: 'A3', orientation: 'landscape' }), {});
    expect(invoke).toHaveBeenCalledWith('print_document', { html: '<html>paged</html>', pageSize: 'A3', orientation: 'portrait' });
  });

  it('keeps a saved landscape choice in storage on macOS', () => {
    onPlatform('MacIntel');
    localStorage.setItem(PDF_SETTINGS_STORAGE_KEY, JSON.stringify(settings({ orientation: 'landscape' })));
    expect(loadPdfSettings().orientation).toBe('landscape');
  });
});

describe('orientation labels', () => {
  it('Polish names', async () => {
    const pl = (await import('../../i18n/locales/pl')).default;
    expect([pl.pdfOrientation, pl.pdfOrientationPortrait, pl.pdfOrientationLandscape]).toEqual(['Orientacja', 'Pionowa', 'Pozioma']);
  });
});

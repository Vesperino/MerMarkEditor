import { test, expect, type Page } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

const DOC_PATH = '/test/web.md';
const IMG_URL = 'https://images.example.test/pic.png';
const DOC = `# Web image\n\n![remote pic](${IMG_URL})\n`;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

async function openDoc(page: Page, loadWebImages: boolean) {
  const requested: string[] = [];
  await page.route('https://images.example.test/**', async (route) => {
    requested.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await page.addInitScript((load: boolean) => {
    localStorage.setItem('mermark-settings', JSON.stringify({ loadWebImages: load, ai: { hasSeenFirstRun: true } }));
  }, loadWebImages);
  await setupTauriMocks(page, { initialFs: { [DOC_PATH]: DOC }, openFilePath: DOC_PATH });
  await page.goto('/');
  await expect(page.locator('.tab-bar .tab')).toContainText('web.md', { timeout: 10_000 });
  await page.waitForSelector('.ProseMirror img.editor-image', { timeout: 10_000 });
  await page.waitForTimeout(500);
  return requested;
}

test.describe('Load web images setting', () => {
  test('off: no request is made and a placeholder keeps the address', async ({ page }) => {
    const requested = await openDoc(page, false);
    const img = page.locator('.ProseMirror img.editor-image').first();
    expect(await img.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    expect(await img.getAttribute('data-original-src')).toBe(IMG_URL);
    expect(requested).toEqual([]);
  });

  test('on (default behaviour): the image is requested', async ({ page }) => {
    const requested = await openDoc(page, true);
    const img = page.locator('.ProseMirror img.editor-image').first();
    expect(await img.getAttribute('src')).toBe(IMG_URL);
    expect(requested.length).toBeGreaterThan(0);
  });
});

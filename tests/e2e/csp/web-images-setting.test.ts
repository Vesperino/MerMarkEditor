import { test, expect } from './fixture';
import { setupTauriMocks } from '../helpers/tauri-mock';

const docPath = '/docs/web.md';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XkAAAAASUVORK5CYII=', 'base64');
const HOST = 'https://images.example.test';

const doc = [
  '# Web images', '',
  `![markdown](${HOST}/markdown.png)`, '',
  `<img src="${HOST}/raw.png" alt="raw">`, '',
  '![by reference][r]', '',
  `[r]: ${HOST}/reference.png`, '',
  '```mermaid',
  'flowchart LR',
  `  A["<img src='${HOST}/label.png' width='20'>"] --> B[Plain]`,
  '```', '',
].join('\n');

async function open(page: import('@playwright/test').Page, loadWebImages: boolean) {
  const requested: string[] = [];
  await page.route(`${HOST}/**`, route => {
    requested.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: 'image/png', body: PNG });
  });
  await page.addInitScript(load => {
    localStorage.setItem('mermark-settings', JSON.stringify({ loadWebImages: load, ai: { hasSeenFirstRun: true } }));
  }, loadWebImages);
  await setupTauriMocks(page, { initialFs: { [docPath]: doc }, openFilePath: docPath });
  await page.goto('/');
  const editor = page.locator('.editor-pane.active .ProseMirror');
  await expect(editor.locator('h1')).toHaveText('Web images');
  await expect(editor.locator('svg[id^="mermaid"]')).toHaveCount(1, { timeout: 30_000 });
  await page.waitForTimeout(800);
  return { requested, editor };
}

test.describe('web image setting together with the app policy', () => {
  test('off: no image request leaves, only image rules are violated, the app still runs', async ({ page, csp }) => {
    const { requested, editor } = await open(page, false);
    expect(requested).toEqual([]);
    const placeholders = await editor.locator('img[data-original-src]').count();
    expect(placeholders).toBeGreaterThanOrEqual(2);
    expect(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')).toContain("img-src 'self' data: blob:");
    const header = await page.evaluate(async () => (await fetch(location.href)).headers.get('content-security-policy'));
    expect(header).toContain("script-src 'self'");
    const violations = await csp.take();
    for (const v of violations) expect(v).toMatch(/img-src/);
  });

  test('on: images are requested as before and the document carries no extra policy', async ({ page }) => {
    const { requested } = await open(page, true);
    expect(requested).toContain('/markdown.png');
    expect(requested).toContain('/raw.png');
    expect(await page.locator('meta[http-equiv="Content-Security-Policy"]').count()).toBe(0);
  });
});

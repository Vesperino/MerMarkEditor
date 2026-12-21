import { test, expect, type Page } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

const path = '/docs/diagram.md';
const LINK = 'https://example.com/done';

const open = async (page: Page, diagram: string) => {
  await setupTauriMocks(page, { initialFs: { [path]: `# Diagram\n\n\`\`\`mermaid\n${diagram}\n\`\`\`\n` }, openFilePath: path });
  await page.goto('/');
  const svg = page.locator('.editor-pane.active .ProseMirror svg[id^="mermaid"]').first();
  await expect(svg).toBeVisible({ timeout: 15_000 });
  return svg;
};

const linked = 'flowchart LR\n  A --> B\n  click B "https://example.com/done"';

test('a link in a diagram goes through the app\'s link dialog', async ({ page }) => {
  const svg = await open(page, linked);
  await svg.locator('a').first().click();
  await expect(page.locator('.dialog-url')).toHaveText(LINK);
  await expect(page).toHaveURL(/localhost:1421\/$/);
});

test('a link in the enlarged diagram view goes through the same dialog', async ({ page }) => {
  const svg = await open(page, linked);
  await svg.hover();
  await page.locator('.mermaid-toolbar-btn[title^="Fullscreen"]').first().click();
  const enlarged = page.locator('.fullscreen-overlay svg a').first();
  await expect(enlarged).toBeVisible();
  await enlarged.click();
  await expect(page.locator('.dialog-url')).toHaveText(LINK);
  await expect(page.locator('.fullscreen-overlay')).toHaveCount(0);
  await expect(page).toHaveURL(/localhost:1421\/$/);
});

test('a diagram cannot carry a script link or pull in outside styles', async ({ page }) => {
  const requested: string[] = [];
  page.on('request', request => { if (/example\.invalid/.test(request.url())) requested.push(request.url()); });
  const svg = await open(page, [
    '%%{init: {"fontFamily": "x;background:url(https://example.invalid/font.woff)", "themeCSS": ".node{background:url(https://example.invalid/theme.png)}"}}%%',
    'flowchart LR',
    '  A --> B',
    '  click A href "javascript:window.__ran=true"',
  ].join('\n'));
  await expect(svg).toBeVisible();
  const markup = await svg.evaluate(el => el.outerHTML);
  expect(markup).not.toMatch(/javascript:/i);
  expect(markup).not.toContain('example.invalid');
  await page.waitForTimeout(500);
  expect(requested).toEqual([]);
});

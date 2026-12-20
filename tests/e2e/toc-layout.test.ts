import { test, expect } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

// ============================================================
// Test suite: table of contents layout (#198)
// The classic side panel (whole structure in one list) stays one click away
// from the floating index, both in Settings and from the contents itself.
// ============================================================

const PATH = '/test/manual.md';
const MARKDOWN = ['# Manual', '', '## Install', '', 'Text', '', '## Usage', '', '### Advanced', '', 'Text'].join('\n');

test.describe('table of contents layout (#198)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1197, height: 797 });
    await page.addInitScript(() => {
      if (!localStorage.getItem('mermark-settings')) {
        localStorage.setItem('mermark-settings', JSON.stringify({ ai: { hasSeenFirstRun: true } }));
      }
    });
    await setupTauriMocks(page, { initialFs: { [PATH]: MARKDOWN }, openFilePath: PATH });
    await page.goto('/');
    await expect(page.locator('.editor-pane.active .tiptap h1')).toBeVisible({ timeout: 10_000 });
  });

  test('defaults to the floating index, no side panel', async ({ page }) => {
    await expect(page.locator('.editor-index')).toHaveCount(1);
    await expect(page.locator('.toc-sidebar')).toHaveCount(0);
  });

  test('Settings can switch to the classic side panel listing every heading', async ({ page }) => {
    await page.locator('.settings-btn').click();
    await page.locator('.settings-tabs').getByRole('button', { name: 'Appearance' }).click();
    await page.getByRole('button', { name: 'Side panel', exact: true }).click();
    await page.keyboard.press('Escape');

    const panel = page.locator('.toc-sidebar .toc-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.toc-item')).toHaveText([/Manual/, /Install/, /Usage/, /Advanced/]);
    await expect(page.locator('.editor-index')).toHaveCount(0);
  });

  test('the contents switch between layouts without opening Settings', async ({ page }) => {
    await page.locator('.editor-index .index-trigger').click();
    await page.getByRole('button', { name: 'Show as side panel' }).click();
    await expect(page.locator('.toc-sidebar .toc-panel')).toBeVisible();

    await page.getByRole('button', { name: 'Show as floating index' }).click();
    await expect(page.locator('.toc-sidebar')).toHaveCount(0);
    await expect(page.locator('.editor-index')).toHaveCount(1);
  });
});

// ============================================================
// Test suite: side of the table of contents panel (#194)
// ============================================================

test.describe('table of contents panel position (#194)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1197, height: 797 });
    await page.addInitScript(() => {
      if (!localStorage.getItem('mermark-settings')) {
        localStorage.setItem(
          'mermark-settings',
          JSON.stringify({ outlineStyle: 'panel', ai: { hasSeenFirstRun: true } }),
        );
      }
    });
    await setupTauriMocks(page, { initialFs: { [PATH]: MARKDOWN }, openFilePath: PATH });
    await page.goto('/');
    await expect(page.locator('.editor-pane.active .tiptap h1')).toBeVisible({ timeout: 10_000 });
  });

  async function boxes(page: import('@playwright/test').Page) {
    const panel = await page.locator('.toc-sidebar .toc-panel').boundingBox();
    const editor = await page.locator('.editor-pane.active .tiptap').boundingBox();
    expect(panel).not.toBeNull();
    expect(editor).not.toBeNull();
    return { panel: panel!, editor: editor! };
  }

  test('the panel is on the left by default and moves to the right from Settings', async ({ page }) => {
    let { panel, editor } = await boxes(page);
    expect(panel.x + panel.width).toBeLessThanOrEqual(editor.x + 1);

    await page.locator('.settings-btn').click();
    await page.locator('.settings-tabs').getByRole('button', { name: 'Appearance' }).click();
    await page.getByRole('button', { name: 'Right', exact: true }).click();
    await page.keyboard.press('Escape');

    ({ panel, editor } = await boxes(page));
    expect(panel.x).toBeGreaterThanOrEqual(editor.x + editor.width - 1);
    expect(panel.x + panel.width).toBeLessThanOrEqual(1197 + 1);
    await expect(page.locator('.toc-sidebar .toc-item')).toHaveCount(4);
  });

  test('the chosen side survives a reload', async ({ page }) => {
    await page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem('mermark-settings') || '{}');
      s.outlinePanelSide = 'right';
      localStorage.setItem('mermark-settings', JSON.stringify(s));
    });
    await page.reload();
    await expect(page.locator('.editor-pane.active .tiptap h1')).toBeVisible({ timeout: 10_000 });
    const { panel, editor } = await boxes(page);
    expect(panel.x).toBeGreaterThanOrEqual(editor.x + editor.width - 1);
  });

  test('the position row is hidden while the floating index is selected', async ({ page }) => {
    await page.locator('.settings-btn').click();
    await page.locator('.settings-tabs').getByRole('button', { name: 'Appearance' }).click();
    await expect(page.getByRole('button', { name: 'Right', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Floating index', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Right', exact: true })).toHaveCount(0);
  });
});

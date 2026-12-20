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

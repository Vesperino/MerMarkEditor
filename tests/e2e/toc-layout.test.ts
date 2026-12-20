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

// Tab order must follow the screen order: a right-hand panel sits after the
// document in the DOM, a left-hand one before it.
test.describe('table of contents panel focus order (#194)', () => {
  const MARP = ['---', 'marp: true', '---', '', '# Slide one', '', '---', '', '## Slide two'].join('\n');

  async function openWith(
    page: import('@playwright/test').Page,
    side: 'left' | 'right',
    files: Record<string, string>,
    path: string,
  ) {
    await page.setViewportSize({ width: 1197, height: 797 });
    await page.addInitScript((value) => {
      localStorage.setItem(
        'mermark-settings',
        JSON.stringify({ outlineStyle: 'panel', outlinePanelSide: value, ai: { hasSeenFirstRun: true } }),
      );
    }, side);
    await setupTauriMocks(page, { initialFs: files, openFilePath: path });
    await page.goto('/');
  }

  // 'before' | 'after': where the document element is relative to the panel in DOM order.
  async function domPosition(page: import('@playwright/test').Page, documentSelector: string) {
    return page.evaluate((selector) => {
      const panel = document.querySelector('.toc-sidebar');
      const doc = document.querySelector(selector);
      if (!panel || !doc) return 'missing';
      return panel.compareDocumentPosition(doc) & Node.DOCUMENT_POSITION_FOLLOWING ? 'before' : 'after';
    }, documentSelector);
  }

  for (const side of ['left', 'right'] as const) {
    test(`regular editor, ${side}: DOM order matches the screen order`, async ({ page }) => {
      await openWith(page, side, { [PATH]: MARKDOWN }, PATH);
      await expect(page.locator('.toc-sidebar .toc-panel')).toBeVisible({ timeout: 10_000 });
      await expect(page.locator('.toc-sidebar')).toHaveCount(1);
      expect(await domPosition(page, '.split-container')).toBe(side === 'left' ? 'before' : 'after');
      const panel = (await page.locator('.toc-sidebar .toc-panel').boundingBox())!;
      const editor = (await page.locator('.split-container').boundingBox())!;
      if (side === 'left') expect(panel.x + panel.width).toBeLessThanOrEqual(editor.x + 1);
      else expect(panel.x).toBeGreaterThanOrEqual(editor.x + editor.width - 1);
    });

    test(`large file, ${side}: DOM order matches the screen order`, async ({ page }) => {
      const big = '# Section header\n\nText.\n\n'.repeat(60_000);
      await openWith(page, side, { '/test/big.md': big }, '/test/big.md');
      await expect(page.locator('.lazy-editor')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.toc-sidebar .toc-panel')).toBeVisible({ timeout: 10_000 });
      expect(await domPosition(page, '.lazy-editor')).toBe(side === 'left' ? 'before' : 'after');
    });
  }

  test('Marp, right: editor, live preview, then the panel', async ({ page }) => {
    await openWith(page, 'right', { '/test/slides.md': MARP }, '/test/slides.md');
    await page.locator('.marp-bar-btn:not(.marp-bar-btn--primary)').last().click();
    await expect(page.locator('.marp-live-pane')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.toc-sidebar .toc-panel')).toBeVisible();
    const x = async (selector: string) => (await page.locator(selector).first().boundingBox())!.x;
    expect(await x('.split-container')).toBeLessThan(await x('.marp-live-pane'));
    expect(await x('.marp-live-pane')).toBeLessThan(await x('.toc-sidebar'));
    expect(await domPosition(page, '.marp-live-pane')).toBe('after');
  });
});

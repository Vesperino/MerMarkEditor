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

// Changing the side must not cost the reader their place: the document is not
// moved in the DOM, and the panel keeps its list position and active entry.
test.describe('table of contents panel keeps its state when the side changes (#194)', () => {
  const PATH = '/test/long.md';

  async function open(page: import('@playwright/test').Page, markdown: string) {
    await page.setViewportSize({ width: 1197, height: 797 });
    await page.addInitScript(() => {
      if (!localStorage.getItem('mermark-settings')) {
        localStorage.setItem(
          'mermark-settings',
          JSON.stringify({ outlineStyle: 'panel', ai: { hasSeenFirstRun: true } }),
        );
      }
    });
    await setupTauriMocks(page, { initialFs: { [PATH]: markdown }, openFilePath: PATH });
    await page.goto('/');
  }

  async function chooseSide(page: import('@playwright/test').Page, side: 'Left' | 'Right') {
    await page.locator('.settings-btn').click();
    await page.locator('.settings-tabs').getByRole('button', { name: 'Appearance' }).click();
    await page.getByRole('button', { name: side, exact: true }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.toc-sidebar')).toHaveCount(1);
  }

  // Records every time the document element is taken out of the DOM (a move counts as one).
  async function watchDocumentNode(page: import('@playwright/test').Page, documentSelector: string) {
    await page.evaluate((selector) => {
      const node = document.querySelector(selector)!;
      (window as unknown as { __docRemovals: number }).__docRemovals = 0;
      new MutationObserver((records) => {
        for (const r of records) {
          for (const removed of r.removedNodes) if (removed === node) (window as unknown as { __docRemovals: number }).__docRemovals++;
        }
      }).observe(node.parentElement!, { childList: true });
    }, documentSelector);
  }
  const documentRemovals = (page: import('@playwright/test').Page) =>
    page.evaluate(() => (window as unknown as { __docRemovals: number }).__docRemovals);

  // Scrolls the document and the panel list, then reports where both ended up.
  async function scrollBoth(page: import('@playwright/test').Page, documentSelector: string, doc: number, list: number) {
    await page.evaluate(([selector, docTop, listTop]) => {
      const scroller = (document.querySelector(selector) as HTMLElement | null)!;
      scroller.scrollTop = docTop as number;
      (document.querySelector('.toc-sidebar .toc-content') as HTMLElement).scrollTop = listTop as number;
    }, [documentSelector, doc, list] as const);
    await page.waitForTimeout(300);
  }

  async function positions(page: import('@playwright/test').Page, documentSelector: string) {
    return page.evaluate((selector) => ({
      doc: Math.round((document.querySelector(selector) as HTMLElement).scrollTop),
      list: Math.round((document.querySelector('.toc-sidebar .toc-content') as HTMLElement).scrollTop),
      active: document.querySelector('.toc-sidebar .toc-item.active .toc-item-text')?.textContent ?? null,
    }), documentSelector);
  }

  test('regular document: both scroll positions survive left, right and left again', async ({ page }) => {
    const markdown = Array.from({ length: 80 }, (_, i) => `# Heading ${i + 1}\n\n${'Some text. '.repeat(120)}\n`).join('\n');
    await open(page, markdown);
    await expect(page.locator('.toc-sidebar .toc-item')).toHaveCount(80, { timeout: 15_000 });
    // The scrolling element of a regular document is the nearest scrollable ancestor of the editor.
    const selector = await page.evaluate(() => {
      let el = document.querySelector('.editor-pane.active .tiptap')?.parentElement ?? null;
      while (el && !(el.scrollHeight > el.clientHeight + 50 && getComputedStyle(el).overflowY !== 'visible')) el = el.parentElement;
      if (!el) return '';
      el.setAttribute('data-test-scroller', '');
      return '[data-test-scroller]';
    });
    expect(selector).not.toBe('');
    await scrollBoth(page, selector, 6000, 800);
    const before = await positions(page, selector);
    expect(before.doc).toBeGreaterThan(5000);
    expect(before.list).toBeGreaterThan(500);
    await watchDocumentNode(page, '.editor-area .split-container');

    await chooseSide(page, 'Right');
    expect(await positions(page, selector)).toEqual(before);
    await chooseSide(page, 'Left');
    expect(await positions(page, selector)).toEqual(before);
    expect(await documentRemovals(page)).toBe(0);
  });

  test('large file: list position and active entry survive left, right and left again', async ({ page }) => {
    const big = Array.from({ length: 60_000 }, (_, i) => `# Section ${i + 1}\n\nText.\n`).join('\n');
    await open(page, big);
    await expect(page.locator('.lazy-editor')).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('.toc-sidebar .toc-item').first()).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => {
      (document.querySelector('.toc-sidebar .toc-content') as HTMLElement).scrollTop = 160_000;
    });
    await page.waitForTimeout(500);
    await page.locator('.toc-sidebar .toc-item').nth(3).click();
    await expect(page.locator('.toc-sidebar .toc-item.active')).toHaveCount(1);
    await page.waitForTimeout(500);
    const read = () => page.evaluate(() => ({
      list: Math.round((document.querySelector('.toc-sidebar .toc-content') as HTMLElement).scrollTop),
      doc: Math.round((document.querySelector('.lazy-editor') as HTMLElement).scrollTop),
      active: document.querySelector('.toc-sidebar .toc-item.active .toc-item-text')?.textContent ?? null,
    }));
    // The lazy document keeps measuring its sections for a moment after a jump.
    let before = await read();
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(250);
      const next = await read();
      if (next.doc === before.doc) break;
      before = next;
    }
    await watchDocumentNode(page, '.large-editor-body .lazy-editor');
    expect(before.list).toBeGreaterThan(100_000);
    expect(before.active).not.toBeNull();
    expect(before.doc).toBeGreaterThan(0);

    await chooseSide(page, 'Right');
    expect(await read()).toEqual(before);
    await chooseSide(page, 'Left');
    expect(await read()).toEqual(before);
    expect(await documentRemovals(page)).toBe(0);
  });
});

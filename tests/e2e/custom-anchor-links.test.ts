import { test, expect, type Locator, type Page } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

// ============================================================
// Test suite: links to custom anchors (#199)
// `[x](#part-01)` must reach `<a id="part-01"></a>` / `<a name="...">` the way
// it does on GitHub, in the visual view, Code + Preview and large-file mode.
// ============================================================

const PAD = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1} to make the page scroll.\n`).join('\n');

const MARKDOWN = [
  '# Example: custom anchor links',
  '',
  '- [Section 1](#part-01)',
  '- [Section 2](#part-02)',
  '- [Named](#legacy-name)',
  '',
  PAD,
  '<a id="part-01"></a>',
  '',
  '## Section 1',
  '',
  'If the link above works, you jumped here.',
  '',
  PAD,
  '<a id="part-02"></a>',
  '',
  '## Section 2',
  '',
  'Inline anchor <a name="legacy-name"></a>in a sentence.',
  '',
  PAD,
].join('\n');

const PATH = '/test/anchors.md';


async function expectAnchorNearTop(anchor: Locator, scroller: Locator) {
  const handle = await scroller.elementHandle();
  await expect.poll(async () => anchor.evaluate((el, root) =>
    el.getBoundingClientRect().top - (root as Element).getBoundingClientRect().top, handle), { timeout: 5_000 })
    .toBeLessThan(120);
  const top = await anchor.evaluate((el, root) =>
    el.getBoundingClientRect().top - (root as Element).getBoundingClientRect().top, handle);
  expect(top).toBeGreaterThan(-5);
}

async function openDocument(page: Page, content: string) {
  await page.setViewportSize({ width: 1197, height: 797 });
  await setupTauriMocks(page, { initialFs: { [PATH]: content }, openFilePath: PATH });
  await page.goto('/');
  await page.waitForSelector('.tab-bar', { timeout: 10_000 });
}

test.describe('custom anchor links (#199)', () => {
  test('visual view: id and name anchors are link targets, and stay in the document', async ({ page }) => {
    await openDocument(page, MARKDOWN);
    const visual = page.locator('.editor-pane.active .editor-container');
    await expect(visual.locator('.tiptap h2').first()).toBeVisible({ timeout: 10_000 });

    // The author's value never becomes a real id/name in the app DOM.
    await expect(page.locator('a#part-01, a[name="part-01"]')).toHaveCount(0);
    await expect(visual.locator('a[data-anchor-id="part-01"]')).toHaveCount(1);

    await visual.getByRole('link', { name: 'Section 2' }).click();
    await expectAnchorNearTop(visual.locator('a[data-anchor-id="part-02"]'), visual);

    await visual.evaluate(el => { el.scrollTop = 0; });
    await visual.getByRole('link', { name: 'Section 1' }).click();
    await expectAnchorNearTop(visual.locator('a[data-anchor-id="part-01"]'), visual);

    await visual.evaluate(el => { el.scrollTop = 0; });
    await visual.getByRole('link', { name: 'Named' }).click();
    await expectAnchorNearTop(visual.locator('a[data-anchor-name="legacy-name"]'), visual);
  });

  test('visual view: heading slug links still work', async ({ page }) => {
    await openDocument(page, MARKDOWN.replace('(#part-02)', '(#section-2)'));
    const visual = page.locator('.editor-pane.active .editor-container');
    await expect(visual.locator('.tiptap h2').first()).toBeVisible({ timeout: 10_000 });

    await visual.getByRole('link', { name: 'Section 2' }).click();
    await expectAnchorNearTop(visual.locator('h2#section-2'), visual);
  });

  test('Code + Preview: anchor links scroll the preview', async ({ page }) => {
    await openDocument(page, MARKDOWN);
    await expect(page.locator('.editor-pane.active .tiptap h2').first()).toBeVisible({ timeout: 10_000 });
    await page.locator('.split-editor-toggle-btn').first().click();

    const preview = page.locator('.split-editor-preview .editor-container');
    await expect(preview.locator('a[data-anchor-id="part-02"]')).toHaveCount(1);
    await preview.getByRole('link', { name: 'Section 2' }).click();
    await expectAnchorNearTop(preview.locator('a[data-anchor-id="part-02"]'), preview);
  });

  test('large-file mode: a link reaches an anchor in a chunk that was not rendered', async ({ page }) => {
    const filler = 'Filler paragraph that makes this document large enough for lazy mode.\n\n'.repeat(16_000);
    const big = [
      '# Big document',
      '',
      '[Jump to the end](#far-away)',
      '',
      filler,
      '<a id="far-away"></a>',
      '',
      '## The end',
      '',
      'Reached.',
      '',
    ].join('\n');
    expect(big.length).toBeGreaterThan(1_000_000);

    await openDocument(page, big);
    const scroller = page.locator('.lazy-editor');
    await expect(scroller).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('a[data-anchor-id="far-away"]')).toHaveCount(0);

    await scroller.getByRole('link', { name: 'Jump to the end' }).click();
    await expect.poll(() => scroller.evaluate(el => el.scrollTop), { timeout: 10_000 }).toBeGreaterThan(5_000);
    const anchor = scroller.locator('a[data-anchor-id="far-away"]');
    await expect(anchor).toHaveCount(1);
    await expectAnchorNearTop(anchor, scroller);
  });
});

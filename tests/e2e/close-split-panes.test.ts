import { test, expect } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

const PATH_A = '/test/left.md';
const PATH_B = '/test/right.md';

test('window close asks about an unsaved tab in the pane that is not active and saves its content', async ({ page }) => {
  const { getFs, openFilesFromOs } = await setupTauriMocks(page, {
    initialFs: { [PATH_A]: '# Left\n', [PATH_B]: '# Right\n' },
    openFilePath: PATH_A,
  });
  await page.goto('/');
  await expect(page.locator('.tab-bar .tab')).toContainText('left.md');

  await page.getByRole('button', { name: 'Split', exact: true }).first().click();
  const panes = page.locator('.editor-pane');
  await expect(panes).toHaveCount(2);
  // Make the right pane active and open the second file there.
  await panes.nth(1).click();
  await openFilesFromOs(PATH_B);
  await expect(page.locator('.tab-bar .tab').filter({ hasText: 'right.md' })).toBeVisible();

  // Edit the right-pane document, then make the left pane the active one.
  await page.waitForTimeout(800);
  await panes.nth(1).locator('.ProseMirror').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' edited');
  await expect(page.locator('.tab-unsaved')).toHaveCount(1);
  await panes.nth(0).locator('.ProseMirror').click();
  await expect(page.locator('.tab-unsaved')).toHaveCount(1);

  await page.evaluate(() => (window as any).__emitMockEvent('tauri://close-requested', null));
  await expect(page.locator('.dialog')).toContainText('right.md');
  await page.locator('.dialog .btn-save').click();
  await expect.poll(() => getFs()[PATH_B]).toContain('edited');
  expect(getFs()[PATH_A]).toBe('# Left\n');
});

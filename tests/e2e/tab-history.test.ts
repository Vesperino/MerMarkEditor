import { expect, test } from '@playwright/test';
import { codeEditor, openCodeView } from './helpers/code-editor';
import { setupTauriMocks } from './helpers/tauri-mock';

const notice = '/test/notice.md';
const runbook = '/test/runbook.md';
const initialFs = { [notice]: '# Export maintenance\n\nExports will queue.\n', [runbook]: '# Thursday rollout\n\nPause the workers.\n' };

test('Undo after consulting another tab only undoes the edit in the current file', async ({ page }) => {
  const { getFs } = await setupTauriMocks(page, { initialFs, openFilePaths: [runbook, notice] });
  await page.goto('/');
  const tab = (name: string) => page.locator('.tab').filter({ hasText: name });
  const dirty = tab('notice.md').locator('.tab-unsaved');
  const heading = page.locator('.ProseMirror h1');
  await expect(heading).toHaveText('Export maintenance');
  await heading.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' on Friday');
  await expect(heading).toHaveText('Export maintenance on Friday');

  await tab('runbook.md').click();
  await expect(heading).toHaveText('Thursday rollout');
  await tab('notice.md').click();
  await expect(heading).toHaveText('Export maintenance on Friday');
  await heading.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(heading).toHaveText('Export maintenance');
  await expect(dirty).toHaveCount(0);

  // The other tab has no edits, and visiting it must not discard Redo.
  await tab('runbook.md').click();
  await heading.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(heading).toHaveText('Thursday rollout');
  await tab('notice.md').click();
  await heading.click();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(heading).toHaveText('Export maintenance on Friday');
  await expect(dirty).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(dirty).toHaveCount(0);
  expect(getFs()[notice]).toContain('Export maintenance on Friday');

  // Undo across a save must mark the file dirty again.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(dirty).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(getFs).toEqual(initialFs);
});

for (const mode of ['Code', 'Code + Preview']) {
  test(`${mode} keeps undo and redo local to each tab on keyboard switches`, async ({ page }) => {
    await setupTauriMocks(page, { initialFs, openFilePaths: [runbook, notice] });
    await page.goto('/');
    await expect(page.locator('.ProseMirror h1')).toHaveText('Export maintenance');
    if (mode === 'Code') await openCodeView(page);
    else await page.getByRole('button', { name: mode, exact: true }).click();
    const editor = codeEditor(page);
    await editor.click();
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.press('End');
    await page.keyboard.insertText(' on Friday');
    await expect(editor).toContainText('on Friday');
    await page.keyboard.press('Control+PageDown');
    await expect(editor).toContainText('Thursday rollout');
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toContainText('Thursday rollout');
    await page.keyboard.press('Control+PageDown');
    await expect(editor).toContainText('on Friday');
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toContainText('Export maintenance');
    await expect(editor).not.toContainText('Friday');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toContainText('Export maintenance on Friday');
  });
}

test('a file opened into an empty untitled tab cannot redo the previous draft', async ({ page }) => {
  const blank = '/test/blank.md';
  const { openFilesFromOs } = await setupTauriMocks(page, { initialFs: { [blank]: '' } });
  await page.goto('/');
  const editor = page.locator('.ProseMirror');
  await editor.click();
  await page.keyboard.insertText('Discarded draft');
  await expect(editor).toHaveText('Discarded draft');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).toHaveText('');
  await openFilesFromOs(blank);
  await expect(page.locator('.tab .tab-name')).toHaveText('blank.md');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(editor).toHaveText('');
  await expect(page.locator('.tab-unsaved')).toHaveCount(0);
});

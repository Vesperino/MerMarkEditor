import { expect, test } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

test('a partial restore preserves the saved file list', async ({ page }) => {
  const availablePath = '/docs/available.md';
  const missingPath = '/docs/missing.md';
  const session = JSON.stringify({
    panes: [{ tabs: [{ filePath: availablePath }, { filePath: missingPath }] }],
  });
  await page.addInitScript(savedSession => {
    localStorage.setItem('mermark-session', savedSession);
  }, session);
  const { getCalls } = await setupTauriMocks(page, {
    initialFs: { [availablePath]: '# Available\n' },
  });

  await page.clock.install();
  await page.goto('/');
  await expect(page.locator('.tab-bar .tab.active')).toContainText('available.md');
  await expect.poll(() => getCalls().some(call => call.cmd === 'read' && call.args === missingPath)).toBe(true);
  await page.clock.fastForward(1_100);

  expect(await page.evaluate(() => localStorage.getItem('mermark-session'))).toBe(session);
});

test('a window opened by tab drag shows the document and preserves the main session', async ({ page }) => {
  const detachedPath = '/docs/100% finished.md';
  const mainSession = JSON.stringify({
    panes: [{ tabs: [{ filePath: '/docs/other.md' }] }],
  });
  await page.addInitScript(session => {
    localStorage.setItem('mermark-session', session);
  }, mainSession);
  await setupTauriMocks(page, {
    windowLabel: 'window-1',
    initialFs: { [detachedPath]: '# Detached document\n' },
  });

  await page.clock.install();
  await page.goto('/index.html?' + new URLSearchParams({ file: detachedPath }));
  await expect(page.getByRole('heading', { name: 'Detached document' })).toBeVisible();
  await page.clock.fastForward(1_100);

  expect(await page.evaluate(() => localStorage.getItem('mermark-session'))).toBe(mainSession);
});

test('a startup batch opens with the last document rendered', async ({ page }) => {
  const first = '/docs/First.md';
  const last = '/docs/Last.md';
  await setupTauriMocks(page, {
    initialFs: { [first]: '# First document\n', [last]: '# Last document\n' },
    openFilePaths: [first, last],
  });

  await page.goto('/');
  await expect(page.locator('.tab-bar .tab')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Last document' })).toBeVisible();
});

test('drag-drop works while the native open queue is still pending', async ({ page }) => {
  const dropped = '/docs/dropped.md';
  await page.addInitScript(() => {
    (window as unknown as { __holdPendingOpen: Promise<void> }).__holdPendingOpen = new Promise(() => {});
  });
  await setupTauriMocks(page, { initialFs: { [dropped]: '# Dropped document\n' } });

  await page.goto('/');
  await expect.poll(async () => {
    await page.evaluate(path => {
      (window as unknown as { __emitMockEvent: (e: string, p: unknown) => void })
        .__emitMockEvent('tauri://drag-drop', { paths: [path] });
    }, dropped);
    return page.locator('.tab-bar .tab', { hasText: 'dropped.md' }).count();
  }).toBeGreaterThan(0);
});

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

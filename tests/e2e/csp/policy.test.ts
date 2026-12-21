import { test, expect } from './fixture';
import { appCspHeader } from '../helpers/csp-policy';
import { setupTauriMocks } from '../helpers/tauri-mock';

test('the app page is served with the policy from the app config', async ({ page }) => {
  const policy = appCspHeader();
  expect(policy, 'tauri.conf.json defines a policy').toBeTruthy();
  const response = await page.goto('/');
  expect(response?.headers()['content-security-policy']).toBe(policy);
});

test('the policy is enforced: inline scripts, outside connections and frames are blocked', async ({ page, csp }) => {
  await setupTauriMocks(page, {});
  await page.goto('/');
  await page.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.__ran = true';
    document.head.append(script);
    void fetch('https://example.invalid/data').catch(() => undefined);
    const frame = document.createElement('iframe');
    frame.src = 'https://example.invalid/';
    document.body.append(frame);
  });
  await expect.poll(async () => (await csp.take()).length).toBeGreaterThanOrEqual(3);
  expect(await page.evaluate(() => (window as unknown as { __ran?: boolean }).__ran)).toBeUndefined();
  await page.waitForTimeout(300); // the console copy of a report can arrive after the page event
  await csp.take();
});

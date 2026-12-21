import { test, expect, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { setupTauriMocks } from './helpers/tauri-mock';

// A local TCP listener stands in for "somewhere outside the app". Any connection
// to it means an embedding element was loaded from an outside address.
let server: Server;
let port = 0;
let connections = 0;

test.beforeAll(async () => {
  server = createServer((socket) => {
    connections += 1;
    socket.on('error', () => {});
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const DOC_PATH = '/test/frames.md';
const deck = (origin: string) => [
  '---', 'marp: true', '---', '',
  '# Frames deck', '',
  `<iframe src="${origin}/frame-a.html"></iframe>`, '',
  `<iframe src="//127.0.0.1:${port}/frame-b.html"></iframe>`, '',
  `<object data="${origin}/object.pdf"></object>`, '',
  `<embed src="${origin}/embed.pdf">`, '',
  '<svg viewBox="0 0 10 10"><template><p>inside</p></template></svg>', '',
  `<noscript><p title="</noscript><iframe src=${origin}/noscript.html>"></noscript>`, '',
  '---', '',
  '# Second slide', '',
  'still readable',
  '',
].join('\n');

async function open(page: Page, content: string) {
  await page.addInitScript(() => {
    localStorage.setItem('mermark-settings', JSON.stringify({ ai: { hasSeenFirstRun: true } }));
  });
  await setupTauriMocks(page, { initialFs: { [DOC_PATH]: content }, openFilePath: DOC_PATH });
  await page.goto('/');
  await expect(page.locator('.tab-bar .tab')).toContainText('frames.md', { timeout: 10_000 });
  await page.waitForSelector('.ProseMirror', { timeout: 10_000 });
  await page.waitForTimeout(1500);
}

async function palette(page: Page, command: string) {
  await page.keyboard.press('ControlOrMeta+Shift+P');
  await page.getByRole('combobox', { name: 'Command Palette' }).fill(command);
  await page.keyboard.press('Enter');
}

const linkDeck = (origin: string) => [
  '---', 'marp: true', '---', '',
  '# Links deck', '',
  `<link rel="prefetch" href="${origin}/pf.html">`,
  `<link rel="prerender" href="${origin}/pr.html">`,
  `<link rel="preconnect" href="${origin}">`,
  `<link rel="dns-prefetch" href="//127.0.0.1:${port}">`,
  `<link rel="stylesheet" href="${origin}/s.css">`, '',
  '---', '',
  '# Second slide', '',
  'still readable',
  '',
].join('\n');

async function viewDeck(page: Page, content: string) {
  await open(page, content);
  await palette(page, 'Live preview');
  await page.waitForTimeout(2500);
  await expect(page.locator('.marp-live').first()).toBeVisible();
  const live = connections;
  await palette(page, 'Present as Marp');
  await expect(page.locator('.marp-frame')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(3000);
  const inside = await page.evaluate(() => {
    const doc = (document.querySelector('.marp-frame') as HTMLIFrameElement).contentDocument!;
    return {
      frames: doc.querySelectorAll('iframe, frame, object, embed').length,
      links: doc.querySelectorAll('link').length,
      text: doc.body.textContent ?? '',
      slides: doc.querySelectorAll('svg[data-marpit-svg]').length,
    };
  });
  return { live, inside };
}

test.describe('link elements in a Marp deck', () => {
  for (const scheme of ['http', 'https']) {
    test(`${scheme} addresses: prefetch, prerender and the rest open no connection`, async ({ page }) => {
      connections = 0;
      const { live, inside } = await viewDeck(page, linkDeck(`${scheme}://127.0.0.1:${port}`));
      expect(live).toBe(0);
      expect(connections).toBe(0);
      expect(inside.links).toBe(0);
      expect(inside.slides).toBe(2);
      expect(inside.text).toContain('still readable');
    });
  }
});

test.describe('embedded frames in a Marp deck', () => {
  for (const scheme of ['http', 'https']) {
    test(`${scheme} addresses: no connection from the live preview or Present`, async ({ page }) => {
      connections = 0;
      await open(page, deck(`${scheme}://127.0.0.1:${port}`));
      await palette(page, 'Live preview');
      await page.waitForTimeout(2000);
      await expect(page.locator('.marp-live').first()).toBeVisible();
      expect(connections).toBe(0);

      await palette(page, 'Present as Marp');
      await expect(page.locator('.marp-frame')).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(2500);

      const inside = await page.evaluate(() => {
        const doc = (document.querySelector('.marp-frame') as HTMLIFrameElement).contentDocument!;
        return {
          frames: doc.querySelectorAll('iframe, frame, object, embed').length,
          text: doc.body.textContent ?? '',
          slides: doc.querySelectorAll('svg[data-marpit-svg]').length,
        };
      });
      expect(connections).toBe(0);
      expect(inside.frames).toBe(0);
      expect(inside.slides).toBe(2);
      expect(inside.text).toContain('still readable');
      expect(connections).toBe(0);
    });
  }
});

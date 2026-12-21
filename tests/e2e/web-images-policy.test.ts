import { test, expect, type Page } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

// Every image address in these documents points at one sentinel host, so any
// request to it means an image was fetched from the network.
const HOST = 'sentinel.test';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const u = (id: string) => `https://${HOST}/${id}.png`;

const DOC_PATH = '/test/policy.md';
const CASES: Array<{ id: string; source: string }> = [
  { id: 'c01-http', source: `![x](http://${HOST}/c01-http.png)` },
  { id: 'c02-https', source: `![x](${u('c02-https')})` },
  { id: 'c03-upper', source: `![x](HTTPS://${HOST}/c03-upper.png)` },
  { id: 'c04-protocol-relative', source: `![x](//${HOST}/c04-protocol-relative.png)` },
  { id: 'c05-one-slash', source: `![x](https:/${HOST}/c05-one-slash.png)` },
  { id: 'c06-no-slash', source: `![x](https:${HOST}/c06-no-slash.png)` },
  { id: 'c07-entity-md', source: `![x](&#104;ttps://${HOST}/c07-entity-md.png)` },
  // Not decoded by the Markdown parser: stays a relative path on the app origin, never the sentinel host.
  { id: 'c08-named-entity-md', source: `![x](https&colon;//${HOST}/c08-named-entity-md.png)` },
  { id: 'c09-html-quoted', source: `<img src="${u('c09-html-quoted')}">` },
  { id: 'c10-html-unquoted', source: `<img src=${u('c10-html-unquoted')}>` },
  { id: 'c11-html-upper', source: `<IMG SRC="HTTPS://${HOST}/c11-html-upper.png">` },
  { id: 'c12-html-entity', source: `<img src="&#104;ttps://${HOST}/c12-html-entity.png">` },
  { id: 'c13-html-tab-entity', source: `<img src="ht&#9;tps://${HOST}/c13-html-tab-entity.png">` },
  { id: 'c14-html-newline-entity', source: `<img src="&#10;https://${HOST}/c14-html-newline-entity.png">` },
  { id: 'c15-html-tab-char', source: `<img src="ht\ttps://${HOST}/c15-html-tab-char.png">` },
  { id: 'c16-html-control', source: `<img src="&#1;https://${HOST}/c16-html-control.png">` },
  { id: 'c17-html-one-slash', source: `<img src="https:/${HOST}/c17-html-one-slash.png">` },
  { id: 'c18-srcset', source: `<img alt="s" srcset="${u('c18-srcset')} 1x">` },
  { id: 'c19-picture', source: `<picture><source srcset="${u('c19-picture')}"><img alt="p"></picture>` },
  { id: 'c20-style', source: `<div style="background:url(${u('c20-style')});height:12px">s</div>` },
  { id: 'c21-link', source: `[![x](${u('c21-link')})](https://example.test/page)` },
  { id: 'c22-table', source: `| a |\n|---|\n| ![x](${u('c22-table')}) |` },
  { id: 'c23-details', source: `<details open><summary>d</summary><img src="${u('c23-details')}"></details>` },
  { id: 'c24-mermaid', source: `\`\`\`mermaid\ngraph TD\nA["<img src='${u('c24-mermaid')}'>"] --> B\n\`\`\`` },
];
const DOC = `# Policy\n\n${CASES.map(c => c.source).join('\n\n')}\n`;

const MARP_PATH = '/test/deck.md';
const MARP_CASES = ['m1-raw-img', 'm2-markdown-bg', 'm3-style-bg', 'm4-markdown-image'];
const MARP_DOC = `---\nmarp: true\n---\n\n# Deck\n\n<img src="${u('m1-raw-img')}">\n\n![bg](${u('m2-markdown-bg')})\n\n---\n\n<div style="background-image:url('${u('m3-style-bg')}');height:40px">x</div>\n\n![w:100](${u('m4-markdown-image')})\n`;

async function open(page: Page, loadWebImages: boolean, path: string, content: string, mocks?: { getFs?: (fn: () => Record<string, string>) => void }) {
  const requested: string[] = [];
  // A request counts only when it reaches the network layer (the route handler runs);
  // loads refused by the document policy never get there.
  const refused: string[] = [];
  page.on('requestfailed', (req) => { if (new URL(req.url()).hostname === HOST) refused.push(`${req.url()} ${req.failure()?.errorText}`); });
  await page.route((url) => url.hostname === HOST, async (route) => {
    requested.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await page.addInitScript((load: boolean) => {
    localStorage.setItem('mermark-settings', JSON.stringify({ loadWebImages: load, ai: { hasSeenFirstRun: true } }));
  }, loadWebImages);
  const tauri = await setupTauriMocks(page, { initialFs: { [path]: content }, openFilePath: path });
  mocks?.getFs?.(tauri.getFs);
  await page.goto('/');
  await expect(page.locator('.tab-bar .tab')).toContainText(path.split('/').pop()!, { timeout: 10_000 });
  await page.waitForSelector('.ProseMirror', { timeout: 10_000 });
  await page.waitForTimeout(2500);
  return requested;
}

async function present(page: Page) {
  await page.keyboard.press('ControlOrMeta+Shift+P');
  await page.getByRole('combobox', { name: 'Command Palette' }).fill('Present as Marp');
  await page.keyboard.press('Enter');
  await expect(page.locator('.marp-frame')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(2000);
}

const ids = (urls: string[]) => urls.map(url => url.split('/').pop()!.replace('.png', ''));

test.describe('web images off: nothing is requested', () => {
  test('document with every address spelling', async ({ page }) => {
    const requested = await open(page, false, DOC_PATH, DOC);
    expect(requested).toEqual([]);
    // The document is still shown, and the policy is in the page.
    await expect(page.locator('meta[http-equiv="Content-Security-Policy"][data-mermark-web-images]')).toHaveAttribute('content', "img-src 'self' data: blob:; object-src 'none'");
    expect(await page.locator('.ProseMirror img[data-original-src]').count()).toBeGreaterThan(5);
  });

  test('embedded objects are not loaded', async ({ page }) => {
    const requested = await open(page, false, DOC_PATH, DOC);
    await page.evaluate((host) => {
      const o = document.createElement('object');
      o.data = `https://${host}/obj-object.png`;
      const e = document.createElement('embed');
      e.src = `https://${host}/obj-embed.png`;
      document.body.append(o, e);
    }, HOST);
    await page.waitForTimeout(1000);
    expect(requested).toEqual([]);
  });

  test('Marp deck in the live preview and in Present (srcdoc frame)', async ({ page }) => {
    const requested = await open(page, false, MARP_PATH, MARP_DOC);
    await page.keyboard.press('ControlOrMeta+Shift+P');
    await page.getByRole('combobox', { name: 'Command Palette' }).fill('Live preview');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(2000);
    // Live preview: images are shown as images, never as raw Markdown text.
    const live = await page.locator('.marp-live').first().evaluate((el) => ({ text: (el as HTMLElement).innerText ?? '', imgs: el.querySelectorAll('img').length }));
    expect(live.text).not.toContain('![');
    expect(live.text).not.toContain('data:image');
    await present(page);
    const frameText = await page.evaluate(() => (document.querySelector('.marp-frame') as HTMLIFrameElement).contentDocument?.body.innerText ?? '');
    expect(frameText).not.toContain('![');
    expect(frameText).not.toContain('data:image');
    expect(ids(requested)).toEqual([]);
  });

  test('the srcdoc frame inherits the policy', async ({ page }) => {
    await open(page, false, MARP_PATH, MARP_DOC);
    await present(page);
    const blocked = await page.evaluate(async (url) => {
      const frame = document.querySelector('.marp-frame') as HTMLIFrameElement;
      const win = frame.contentWindow!;
      return await new Promise<boolean>((resolve) => {
        const img = win.document.createElement('img');
        img.onload = () => resolve(false);
        img.onerror = () => resolve(true);
        img.src = url + '?probe';
        win.document.body.appendChild(img);
      });
    }, u('probe'));
    expect(blocked).toBe(true);
  });
});

test('switching the setting off adds the policy at once; switching it on stops placeholders but keeps the policy until reload', async ({ page }) => {
  await open(page, true, DOC_PATH, '# x\n');
  const policy = page.locator('meta[http-equiv="Content-Security-Policy"][data-mermark-web-images]');
  await expect(policy).toHaveCount(0);
  await page.locator('.settings-btn').click();
  await page.locator('.settings-tab').filter({ hasText: 'General' }).click();
  await page.getByTestId('web-images-off').click();
  await expect(policy).toHaveCount(1);
  await page.getByTestId('web-images-on').click();
  await expect(policy).toHaveCount(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('mermark-settings')!).loadWebImages)).toBe(true);
  await page.reload();
  await expect(page.locator('meta[data-mermark-web-images]')).toHaveCount(0);
});

test('off: an exported Marp deck keeps the original image addresses', async ({ page }) => {
  let getFs: () => Record<string, string> = () => ({});
  const requested = await open(page, false, MARP_PATH, MARP_DOC, { getFs: (fn) => { getFs = fn; } });
  await present(page);
  await page.evaluate(() => { (window as unknown as Record<string, unknown>).__mockDialogSavePath = '/test/deck.html'; });
  await page.locator('.marp-btn--primary').click();
  await expect.poll(() => getFs()['/test/deck.html']).toBeTruthy();
  const html = getFs()['/test/deck.html'];
  for (const id of MARP_CASES) expect(html, id).toContain(`${id}.png`);
  expect(html).not.toContain('stroke-dasharray'); // the placeholder's markup
  expect(requested).toEqual([]);
});

const INJECTED = [
  ['i1-img', `<img src="${u('i1-img')}">`],
  ['i2-srcset', `<img alt="" srcset="${u('i2-srcset')} 1x">`],
  ['i3-picture', `<picture><source srcset="${u('i3-picture')}"><img alt=""></picture>`],
  ['i4-style-bg', `<div style="background:url(${u('i4-style-bg')});height:10px">x</div>`],
  ['i5-svg-image', `<svg width="10" height="10"><image href="${u('i5-svg-image')}" width="10" height="10"/></svg>`],
  ['i6-protocol-relative', `<img src="//${HOST}/i6-protocol-relative.png">`],
  ['i7-css-class', `<style>.leak{background-image:url(${u('i7-css-class')});height:10px}</style><div class="leak">x</div>`],
] as const;

async function inject(page: Page) {
  await page.evaluate((items) => {
    const box = document.createElement('div');
    box.innerHTML = items.map(([, html]) => html).join('');
    document.body.appendChild(box);
    const probe = new Image();
    probe.src = `https://sentinel.test/i8-script-image.png`;
  }, INJECTED.map(([id, html]) => [id, html]));
  await page.waitForTimeout(1500);
}

test.describe('the document policy itself (content that bypasses the converters)', () => {
  test('off: injected elements, CSS backgrounds, SVG images and scripted images are refused', async ({ page }) => {
    const requested = await open(page, false, DOC_PATH, '# x\n');
    await inject(page);
    expect(requested).toEqual([]);
  });

  test('on: the same injected content does fetch', async ({ page }) => {
    const requested = await open(page, true, DOC_PATH, '# x\n');
    await inject(page);
    const got = new Set(ids(requested));
    for (const [id] of INJECTED) expect(got, id).toContain(id);
    expect(got).toContain('i8-script-image');
  });
});

test.describe('web images on: the same documents do fetch', () => {
  test('document with every address spelling', async ({ page }) => {
    const requested = new Set(ids(await open(page, true, DOC_PATH, DOC)));
    const expected = CASES.map(c => c.id);
    // Report which forms are fetched so a form that the app drops before the browser sees it is visible.
    console.log('requested with the setting on:', [...requested].sort().join(', '));
    console.log('not requested with the setting on:', expected.filter(id => !requested.has(id)).join(', '));
    expect(requested.size).toBeGreaterThan(10);
    await expect(page.locator('meta[data-mermark-web-images]')).toHaveCount(0);
  });

  test('Marp deck in Present', async ({ page }) => {
    const requested = await open(page, true, MARP_PATH, MARP_DOC);
    await present(page);
    const got = new Set(ids(requested));
    console.log('marp requested with the setting on:', [...got].sort().join(', '));
    for (const id of MARP_CASES) expect(got, id).toContain(id);
  });
});

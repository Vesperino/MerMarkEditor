import { test, expect } from './fixture';
import { setupTauriMocks } from '../helpers/tauri-mock';

const docPath = '/docs/showcase.md';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7XkAAAAASUVORK5CYII=', 'base64');

const diagrams = [
  'flowchart LR\n  A[Start] --> B{Choice}\n  B -->|yes| C[Done]\n  B -->|no| D[Retry]\n  classDef good fill:#cfc,stroke:#393\n  class C good\n  click C "https://example.com/done" "Open"',
  'sequenceDiagram\n  Alice->>Bob: Hello\n  Bob-->>Alice: Hi',
  'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy\n  Busy --> [*]',
  'classDiagram\n  class Animal {\n    +name\n    +eat()\n  }\n  Animal <|-- Dog',
  'erDiagram\n  CUSTOMER ||--o{ ORDER : places',
  'gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Task :a1, 2026-01-01, 5d',
  'pie title Share\n  "A" : 40\n  "B" : 60',
  'journey\n  title Day\n  section Work\n    Code: 5: Me',
  'mindmap\n  root((Idea))\n    Branch one\n    Branch two',
  'timeline\n  title History\n  2020 : Start\n  2021 : Growth',
  'gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev',
];

export const showcase = [
  '# Showcase', '',
  '## Diagrams', '',
  ...diagrams.flatMap(code => ['```mermaid', code, '```', '']),
  '## Math', '',
  'Inline $E=mc^2$ and a block:', '',
  '$$', '\\int_0^1 x^2\\,dx = \\tfrac13', '$$', '',
  '## Code', '',
  '```ts', 'const answer: number = 42;', '```', '',
  '## Table', '',
  '| Name | Value |', '| --- | --- |', '| a | 1 |', '| b | 2 |', '',
  '## Images', '',
  '![local](./pic.png)', '',
  '![remote](https://images.example.test/remote.png)', '',
].join('\n');

test('a rich document renders under the policy: diagrams, math, code, tables and images', async ({ page }) => {
  await page.route('https://images.example.test/**', route => route.fulfill({ contentType: 'image/png', body: PNG }));
  await setupTauriMocks(page, {
    initialFs: { [docPath]: showcase },
    binaryFiles: { '/docs/pic.png': [...PNG] },
    openFilePath: docPath,
  });
  await page.goto('/');
  const editor = page.locator('.editor-pane.active .ProseMirror');
  await expect(editor.locator('h1')).toHaveText('Showcase');
  await expect(editor.locator('.mermaid-container svg, .mermaid-diagram svg, svg[id^="mermaid"]')).toHaveCount(diagrams.length, { timeout: 30_000 });
  await expect(editor.locator('.katex')).not.toHaveCount(0);
  await expect(editor.locator('pre code')).toContainText('answer');
  await expect(editor.locator('table td')).toHaveCount(4);
  await editor.locator('img').last().scrollIntoViewIfNeeded(); // pictures far down load lazily
  await expect.poll(() => editor.locator('img').evaluateAll(images => images.filter(i => (i as HTMLImageElement).naturalWidth === 1).length)).toBe(2);
  // A data: picture and a blob: picture are allowed to load as well.
  const dataUri = `data:image/png;base64,${PNG.toString('base64')}`;
  expect(await page.evaluate(src => new Promise<number>(resolve => {
    const image = new Image();
    image.onload = () => resolve(image.naturalWidth);
    image.onerror = () => resolve(0);
    image.src = src;
  }), dataUri)).toBe(1);
});

test('outline panel, code view and Code + Preview work under the policy', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('mermark-settings', JSON.stringify({ outlineStyle: 'panel', ai: { hasSeenFirstRun: true } }));
  });
  await setupTauriMocks(page, { initialFs: { [docPath]: showcase }, binaryFiles: { '/docs/pic.png': [...PNG] }, openFilePath: docPath });
  await page.goto('/');
  await expect(page.locator('.toc-panel .toc-item').first()).toContainText('Showcase', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Code', exact: true }).click();
  await expect(page.locator('.code-editor .cm-content')).toBeVisible();
  await page.getByRole('button', { name: 'Code + Preview', exact: true }).click();
  await expect(page.locator('.code-editor .cm-content')).toBeVisible();
  await expect(page.locator('svg[id^="mermaid"]').first()).toBeVisible({ timeout: 15_000 });
});

test('a diagram opens full screen and in its editor', async ({ page }) => {
  await setupTauriMocks(page, { initialFs: { [docPath]: showcase }, openFilePath: docPath });
  await page.goto('/');
  const diagram = page.locator('.editor-pane.active .ProseMirror svg[id^="mermaid"]').first();
  await expect(diagram).toBeVisible({ timeout: 15_000 });
  await diagram.hover();
  await page.locator('.mermaid-toolbar-btn[title^="Fullscreen"]').first().click();
  await expect(page.locator('.fullscreen-overlay svg')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.fullscreen-overlay')).toHaveCount(0);
  await diagram.hover();
  await page.locator('.mermaid-toolbar-btn[title^="Edit"]').first().click();
  await expect(page.locator('.editor-fullscreen svg[id^="mermaid-preview"]').first()).toBeVisible({ timeout: 15_000 });
});

test('Marp slides render in the live preview and the presentation dialog', async ({ page }) => {
  const deck = '---\nmarp: true\ntheme: default\n---\n\n# First slide\n\nHello $x^2$\n\n---\n\n# Second slide\n\n```mermaid\nflowchart LR\n  A --> B\n```\n';
  await setupTauriMocks(page, { initialFs: { '/docs/deck.md': deck }, openFilePath: '/docs/deck.md' });
  await page.goto('/');
  await page.getByRole('button', { name: /Live preview/ }).click();
  await expect(page.locator('.marp-live-preview, .marp-preview-pane, [class*="marp-live"]').first()).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: /Present/ }).first().click();
  const frame = page.frameLocator('iframe[sandbox]').last();
  await expect(frame.locator('svg[data-marpit-svg], section').first()).toBeAttached({ timeout: 15_000 });
});

test('the PDF preview is laid out in pages inside its frame', async ({ page }) => {
  await setupTauriMocks(page, { initialFs: { [docPath]: '# Report\n\nBody text.\n\n<div style="page-break-after: always;"></div>\n\n## Next\n\nMore.' }, openFilePath: docPath });
  await page.goto('/');
  await expect(page.locator('.editor-pane.active .ProseMirror h1')).toBeVisible();
  await page.getByRole('button', { name: 'PDF', exact: true }).click();
  const frame = page.frameLocator('.pdf-preview-frame');
  await expect(frame.locator('.pagedjs_page')).toHaveCount(2, { timeout: 30_000 });
});

test('exporting the document to Word runs under the policy', async ({ page }) => {
  const { getCalls } = await setupTauriMocks(page, { initialFs: { [docPath]: showcase }, binaryFiles: { '/docs/pic.png': [...PNG] }, openFilePath: docPath });
  await page.goto('/');
  await expect(page.locator('.editor-pane.active .ProseMirror h1')).toHaveText('Showcase');
  await page.evaluate(() => { (window as unknown as Record<string, unknown>).__mockDialogSavePath = '/docs/out.docx'; });
  const written = page.waitForEvent('console', { predicate: message => message.text().includes('plugin:fs|write_file'), timeout: 30_000 });
  await page.getByRole('button', { name: 'PDF', exact: true }).locator('xpath=following::button[1]').click(); // the icon-only Word export button
  await written; // the document was built and handed to the file system
  expect(getCalls().some(call => call.cmd === 'dialogSave')).toBe(true);
});

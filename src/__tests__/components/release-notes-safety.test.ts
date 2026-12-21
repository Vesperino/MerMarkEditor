import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { markdownToHtml } from '../../utils/markdown-converter';

const HOSTILE = [
  '## Notes',
  '',
  '[web](https://example.com/page)',
  '',
  '[script link](javascript:alert(1))',
  '',
  '<a href="javascript:alert(2)" onclick="alert(3)">raw</a>',
  '',
  '<details open ontoggle="alert(4)"><summary>more</summary>text</details>',
  '',
  '![pixel](https://example.com/p.png)',
].join('\n');

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn().mockResolvedValue('9.9.9') }));
vi.mock('../../services/releaseNotes', () => ({
  getCurrent: vi.fn(() => ({ version: '9.9.9', tag: 'v9.9.9', title: 't', markdown: HOSTILE })),
  getAll: vi.fn(() => [{ version: '9.9.9', tag: 'v9.9.9', title: 't', markdown: HOSTILE }]),
}));

import UpdateDialog from '../../components/UpdateDialog.vue';
import WhatsNewModal from '../../components/WhatsNewModal.vue';
import ChangelogModal from '../../components/ChangelogModal.vue';
import DOMPurify from 'dompurify';
import { sanitizeReleaseNotesHtml } from '../../utils/release-notes-html';

const FORBIDDEN = /javascript:|\sonclick=|\sontoggle=|\sonerror=|<img|<script|<iframe|<svg|<style/i;
const SHOT = 'https://raw.githubusercontent.com/Vesperino/MerMarkEditor/master/assets/screenshots/markdown-syntax-highlighting.png';

async function settle() {
  await nextTick();
  await nextTick();
}

describe('release notes are rendered through an allowlist', () => {
  it('sanitizer keeps formatting and web links, drops everything else', () => {
    const out = sanitizeReleaseNotesHtml(
      '<p class="x">a <strong>b</strong> <a href="https://example.com" onclick="x()">c</a></p>' +
      '<a href="javascript:alert(1)">d</a><a href="data:text/html,x">e</a><a href="mailto:a@b.c">f</a>' +
      '<img src="https://example.com/p.png" onerror="x()"><script>x()</script><style>*{}</style><iframe src="https://e"></iframe><svg onload="x()"></svg>',
    );
    expect(out).toContain('<strong>b</strong>');
    expect(out).toContain('href="https://example.com"');
    expect(out).not.toMatch(FORBIDDEN);
    expect(out).not.toMatch(/data:|mailto:|onclick/);
  });

  it('keeps a screenshot from a GitHub host and drops every other image', () => {
    const img = (src: string) => `<p><img src="${src}" alt="a" width="48%" onerror="x()" style="x:y"></p>`;
    const kept = sanitizeReleaseNotesHtml(
      `<p><img src="${SHOT}" alt="MerMark" title="t" width="48%" height="10" /></p>`,
    );
    expect(kept).toContain(`src="${SHOT}"`);
    expect(kept).toContain('alt="MerMark"');
    expect(kept).toContain('width="48%"');
    expect(kept).not.toMatch(/onerror|style=/);
    for (const ok of [
      'https://user-images.githubusercontent.com/1/2.png',
      'https://github.com/user-attachments/assets/abc',
    ]) {
      expect(sanitizeReleaseNotesHtml(img(ok))).toContain('<img');
    }
    for (const bad of [
      'https://example.com/p.png',
      'http://raw.githubusercontent.com/a/b.png',
      'data:image/png;base64,AAAA',
      'javascript:alert(1)',
      'https://github.com/other/path.png',
      'https://raw.githubusercontent.com.evil.example/a.png',
      'https://raw.githubusercontent.com@evil.example/a.png',
      'https://raw.githubusercontent.com:8443/a.png',
      '//raw.githubusercontent.com/a.png',
      'blob:https://raw.githubusercontent.com/x',
    ]) {
      expect(sanitizeReleaseNotesHtml(img(bad)), bad).not.toContain('<img');
    }
    expect(sanitizeReleaseNotesHtml('<img srcset="https://example.com/a.png 2x" src="' + SHOT + '">')).not.toContain('srcset');
  });

  it.each(['v0.2.8', 'v0.7.0'])('keeps the screenshots of the real %s notes', (tag) => {
    const md = readFileSync(resolve(__dirname, `../../../docs/release-notes/${tag}/RELEASE_NOTES.md`), 'utf8');
    const out = sanitizeReleaseNotesHtml(markdownToHtml(md));
    expect(out.match(/<img /g)?.length).toBe(2);
    expect(out).toContain('src="https://raw.githubusercontent.com/Vesperino/MerMarkEditor/master/');
    expect(out).not.toMatch(/onerror|<script/);
  });

  it('applies the same allowlist to raw HTML blocks inside the notes', () => {
    const md = [
      '<p><img src="https://example.com/p.png" onerror="x()"><img src="javascript:alert(1)"></p>',
      '',
      '<iframe src="https://example.com"></iframe>',
      '',
      '<p><a href="javascript:alert(1)" onclick="x()">x</a><img src="' + SHOT + '"></p>',
    ].join('\n');
    const out = sanitizeReleaseNotesHtml(markdownToHtml(md));
    expect(out.match(/<img /g)?.length).toBe(1);
    expect(out).not.toMatch(/javascript:|onerror|onclick|<iframe|example\.com\/p\.png/);
    const box = document.createElement('div');
    box.innerHTML = out;
    expect(box.querySelector('iframe')).toBeNull();
  });

  it('expands a raw HTML block placeholder and stays fast on a long run of unfinished ones', () => {
    const encoded = encodeURIComponent('<p>kept <b>text</b></p>');
    expect(sanitizeReleaseNotesHtml(`<div data-safe-html-block="${encoded}"></div>`)).toContain('<b>text</b>');

    const unfinished = '<div data-safe-html-block="'.repeat(250);
    const started = performance.now();
    sanitizeReleaseNotesHtml(unfinished);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('drops identifiers so notes cannot take over an id used by the page', () => {
    const out = sanitizeReleaseNotesHtml('<h2 id="app" class="note">Title</h2><div id="document">x</div>');
    expect(out).not.toMatch(/\bid=/);
    expect(out).toContain('class="note"');
  });

  it('does not leave the image rule active for other users of the sanitizer', () => {
    const other = DOMPurify.sanitize('<img src="https://example.com/x.png">');
    sanitizeReleaseNotesHtml('<img src="https://example.com/x.png">');
    expect(DOMPurify.sanitize('<img src="https://example.com/x.png">')).toBe(other);
  });

  it.each([
    ['update dialog', () => mount(UpdateDialog, { props: { version: '9.9.9', notes: HOSTILE } }), '.update-notes'],
    ['what\'s new', () => mount(WhatsNewModal), '.release-notes-content'],
    ['changelog', () => mount(ChangelogModal), '.release-notes-content'],
  ])('%s shows no script links, handlers or images', async (_name, make, box) => {
    const wrapper = make();
    await settle();
    const html = wrapper.find(box).html();
    expect(html).toContain('Notes');
    expect(html).toContain('https://example.com/page');
    expect(html).not.toMatch(FORBIDDEN);
  });

  it.each([
    ['update dialog', () => mount(UpdateDialog, { props: { version: '9.9.9', notes: HOSTILE } }), '.update-notes'],
    ['what\'s new', () => mount(WhatsNewModal), '.release-notes-content'],
    ['changelog', () => mount(ChangelogModal), '.release-notes-content'],
  ])('%s hands a clicked web link to the app instead of navigating', async (_name, make, box) => {
    const wrapper = make();
    await settle();
    const link = wrapper.find(`${box} a[href^="https://example.com"]`);
    expect(link.exists()).toBe(true);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.element.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(wrapper.emitted('linkClick')?.[0]).toEqual(['https://example.com/page']);
  });
});

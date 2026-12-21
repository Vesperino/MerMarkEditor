import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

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
import { sanitizeReleaseNotesHtml } from '../../utils/release-notes-html';

const FORBIDDEN = /javascript:|\sonclick=|\sontoggle=|\sonerror=|<img|<script|<iframe|<svg|<style/i;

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

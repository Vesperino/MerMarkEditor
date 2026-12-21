import { describe, it, expect, vi } from 'vitest';
import { paneTabContent } from '../../utils/pane-tab-content';
import type { Tab } from '../../composables/useTabs';

const tab = (extra: Partial<Tab> = {}): Tab => ({
  id: 't', filePath: '/a.md', fileName: 'a.md', content: '<p>stored</p>', hasChanges: true, scrollTop: 0, originalMarkdown: null, ...extra,
});
const live = () => ({ getMarkdownOverride: vi.fn(() => null), getEditorHtml: vi.fn(() => '<p>live</p>') });

describe('paneTabContent', () => {
  it('reads the live editor only for the live tab', () => {
    expect(paneTabContent(tab(), true, live())).toEqual({ html: '<p>live</p>' });
  });
  it('uses the stored html of a tab that is not live, even if the editor holds something else', () => {
    const l = live();
    expect(paneTabContent(tab(), false, l)).toEqual({ html: '<p>stored</p>' });
    expect(l.getEditorHtml).not.toHaveBeenCalled();
  });
  it('prefers pending markdown of a tab that is not live', () => {
    expect(paneTabContent(tab({ pendingMarkdown: '# raw' }), false, live())).toEqual({ markdown: '# raw' });
  });
  it('uses the live raw markdown for the live tab', () => {
    const l = { getMarkdownOverride: () => '# live raw', getEditorHtml: () => '<p>x</p>' };
    expect(paneTabContent(tab({ pendingMarkdown: '# stale' }), true, l)).toEqual({ markdown: '# live raw' });
  });
});

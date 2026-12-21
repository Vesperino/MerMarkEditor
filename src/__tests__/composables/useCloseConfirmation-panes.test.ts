import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Tab } from '../../composables/useTabs';
import { captureMarkdownSave } from '../../utils/markdown-save';

const hooks = vi.hoisted(() => ({ onClose: null as null | ((e: { preventDefault: () => void }) => Promise<void>), exit: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (cb: (e: { preventDefault: () => void }) => Promise<void>) => { hooks.onClose = cb; return () => {}; },
  }),
}));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: hooks.exit }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(async () => null) }));

import { useCloseConfirmation } from '../../composables/useCloseConfirmation';

const tab = (id: string, extra: Partial<Tab> = {}): Tab => ({
  id, filePath: `/d/${id}.md`, fileName: `${id}.md`, content: `<p>${id}</p>`, hasChanges: false,
  scrollTop: 0, originalMarkdown: '', ...extra,
});

describe('close prompt with split panes', () => {
  beforeEach(() => { hooks.onClose = null; hooks.exit.mockClear(); });

  const setup = () => {
    const left = tab('left', { hasChanges: false });
    const right = tab('right', { hasChanges: true, pendingMarkdown: '# right edits' });
    const leftDirty = tab('left2', { hasChanges: true, pendingMarkdown: '# left edits' });
    const panes = [{ id: 'p1', tabs: [left, leftDirty] }, { id: 'p2', tabs: [right] }];
    const activeTabs = ref<Tab[]>(panes[0].tabs);
    const saveTab = vi.fn(async (t: Tab, _filePath: string, _snapshot: unknown) => { t.hasChanges = false; return true; });
    const switchToTab = vi.fn(async () => {});
    const close = useCloseConfirmation({
      tabs: activeTabs,
      activeTabId: ref('left'),
      getEditorHtml: () => '<p>live</p>',
      switchToTab,
      saveTab,
      getAllUnsavedTabs: () => panes.flatMap(p => p.tabs.filter(t => t.hasChanges).map(t => ({ paneId: p.id, tab: t }))),
      snapshotForTab: (_paneId, t) => captureMarkdownSave(t, { markdown: t.pendingMarkdown ?? '' }),
    });
    return { close, saveTab, switchToTab, right, leftDirty };
  };

  it('asks about unsaved tabs of every pane, not only the active one', async () => {
    const { close, right, leftDirty } = setup();
    await close.setupCloseHandler();
    const preventDefault = vi.fn();
    await hooks.onClose!({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(close.tabsToSaveCount.value).toBe(2);
    expect(close.currentTabToSave.value?.tab.id).toBe(leftDirty.id);
    close.handleDiscard();
    expect(close.currentTabToSave.value?.tab.id).toBe(right.id);
  });

  it('saves a tab of the other pane with its own content, one tab after another', async () => {
    const { close, saveTab, right } = setup();
    await close.setupCloseHandler();
    await hooks.onClose!({ preventDefault: vi.fn() });
    await close.handleSave();
    await close.handleSave();
    expect(saveTab).toHaveBeenCalledTimes(2);
    expect(saveTab.mock.calls[1][0].id).toBe(right.id);
    expect(saveTab.mock.calls[1][1]).toBe('/d/right.md');
    expect(saveTab.mock.calls[1][2]).toMatchObject({ markdown: '# right edits' });
    expect(hooks.exit).toHaveBeenCalled();
  });

});

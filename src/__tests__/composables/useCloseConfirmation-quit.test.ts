import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ref } from 'vue';
import type { Tab } from '../../composables/useTabs';

vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn(() => ({ onCloseRequested: vi.fn(async () => () => {}) })) }));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(async () => null) }));

import { exit } from '@tauri-apps/plugin-process';
import { useCloseConfirmation } from '../../composables/useCloseConfirmation';

const tab = (name: string, hasChanges: boolean): Tab => ({
  id: name, filePath: `/notes/${name}.md`, fileName: name, content: '<p>x</p>', hasChanges, scrollTop: 0, originalMarkdown: null,
});

function setup(tabs: Tab[]) {
  const list = ref<Tab[]>(tabs);
  const saveTab = vi.fn(async (t: Tab) => { t.hasChanges = false; return true; });
  const flow = useCloseConfirmation({
    tabs: list, activeTabId: ref(tabs[0].id), getEditorHtml: () => '<p>x</p>',
    switchToTab: vi.fn(async () => {}), syncActiveTabContent: vi.fn(), saveTab,
  });
  return { flow, saveTab };
}

describe('useCloseConfirmation quit flow', () => {
  beforeEach(() => vi.clearAllMocks());

  it('finishes at once, without a prompt, when nothing is unsaved', async () => {
    const { flow } = setup([tab('a', false)]);
    expect(flow.hasUnsavedChanges()).toBe(false);
    await expect(flow.runQuitFlow()).resolves.toBe(true);
    expect(flow.showSaveConfirmDialog.value).toBe(false);
  });

  it('asks about each unsaved tab and reports back instead of exiting the app', async () => {
    const { flow, saveTab } = setup([tab('a', true), tab('b', true), tab('c', false)]);
    expect(flow.hasUnsavedChanges()).toBe(true);
    const result = flow.runQuitFlow();
    expect(flow.showSaveConfirmDialog.value).toBe(true);
    expect(flow.currentTabToSave.value?.tab.id).toBe('a');
    expect(flow.tabsToSaveCount.value).toBe(2);
    await flow.handleSave();
    expect(saveTab).toHaveBeenCalledOnce();
    expect(flow.currentTabToSave.value?.tab.id).toBe('b');
    flow.handleDiscard();
    await expect(result).resolves.toBe(true);
    expect(flow.showSaveConfirmDialog.value).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });

  it('keeps the app open when the user cancels', async () => {
    const { flow } = setup([tab('a', true)]);
    const result = flow.runQuitFlow();
    flow.handleCancel();
    await expect(result).resolves.toBe(false);
    expect(flow.showSaveConfirmDialog.value).toBe(false);
    expect(exit).not.toHaveBeenCalled();
  });

  it('still exits the app after a plain window close prompt', async () => {
    const { flow } = setup([tab('a', true)]);
    // A window close (not a quit) keeps its old ending: the app exits.
    const handlers: Array<(event: { preventDefault: () => void }) => Promise<void>> = [];
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    vi.mocked(getCurrentWindow).mockReturnValueOnce({ onCloseRequested: async (h: never) => { handlers.push(h); return () => {}; } } as never);
    await flow.setupCloseHandler();
    const preventDefault = vi.fn();
    await handlers[0]({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    flow.handleDiscard();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });
});

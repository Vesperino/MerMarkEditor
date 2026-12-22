import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn(() => ({ onCloseRequested: vi.fn(async () => () => {}) })) }));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn(async () => null) }));

import SplitContainer from '../../components/SplitContainer.vue';
import { useSplitView } from '../../composables/useSplitView';
import { useCloseConfirmation } from '../../composables/useCloseConfirmation';
import { createDefaultSplitViewState } from '../../types/pane';
import { computed } from 'vue';

const { splitState, createTab, switchTab, getAllUnsavedTabs } = useSplitView();
let wrapper: VueWrapper | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  splitState.value = createDefaultSplitViewState();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = async () => {
  await nextTick();
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
};

/** A window with two documents that both have unsaved edits, wired to the real close prompt. */
async function twoUnsavedDocuments() {
  const c2 = createTab('left', null, '<p>c2</p>', 'c2.md');
  const c3 = createTab('left', null, '<p>c3</p>', 'c3.md');
  wrapper = mount(SplitContainer, { props: { showIndex: false }, attachTo: document.body });
  await settle();
  const pane = splitState.value.panes[0];
  // The empty tab the window starts with is not part of the scenario.
  pane.tabs = pane.tabs.filter((tab) => tab.id === c2 || tab.id === c3);
  // c3 is the document being edited, c2 was edited earlier.
  switchTab('left', c3);
  await settle();
  for (const tab of pane.tabs) tab.hasChanges = true;

  const tabs = computed(() => splitState.value.panes[0].tabs);
  const close = useCloseConfirmation({
    tabs,
    activeTabId: computed(() => splitState.value.panes[0].activeTabId),
    getEditorHtml: () => '',
    switchToTab: async (id) => { switchTab('left', id); },
    saveTab: vi.fn(async () => true),
    getAllUnsavedTabs,
  });
  const names = () => getAllUnsavedTabs().map(({ tab }) => tab.fileName);
  return { close, names };
}

describe('unsaved flag while the shown document changes', () => {
  it('keeps the unsaved flag of documents that are shown one after another', async () => {
    const { names } = await twoUnsavedDocuments();
    const [c2, c3] = splitState.value.panes[0].tabs.map((tab) => tab.id);
    switchTab('left', c3);
    await settle();
    switchTab('left', c2);
    await settle();
    expect(names()).toEqual(['c2.md', 'c3.md']);
  });

  it('still reports no changes after the shown document itself is reloaded', async () => {
    const { names } = await twoUnsavedDocuments();
    const pane = splitState.value.panes[0];
    switchTab('left', pane.tabs[0].id);
    await settle();
    expect(names()).toEqual(['c2.md', 'c3.md']);
    pane.tabs[0].content = '<p>reloaded from disk</p>';
    await settle();
    expect(names()).toEqual(['c3.md']);
  });

  it('asks again about the second document after Discard and Cancel', async () => {
    const { close, names } = await twoUnsavedDocuments();
    // Same sequence as the window close handler.
    close.showSaveConfirmDialog.value = false;
    const flow = close.runQuitFlow();
    await settle();
    expect(close.currentTabToSave.value?.tab.fileName).toBe('c2.md');
    close.handleDiscard();
    await settle();
    expect(close.currentTabToSave.value?.tab.fileName).toBe('c3.md');
    close.handleCancel();
    await settle();
    await expect(flow).resolves.toBe(false);
    expect(names()).toEqual(['c3.md']);
  });

  it('keeps the first document unsaved when Cancel comes straight away', async () => {
    const { close, names } = await twoUnsavedDocuments();
    const flow = close.runQuitFlow();
    await settle();
    expect(close.currentTabToSave.value?.tab.fileName).toBe('c2.md');
    close.handleCancel();
    await settle();
    await expect(flow).resolves.toBe(false);
    expect(names()).toEqual(['c2.md', 'c3.md']);
    // The next prompt asks about the first one again; discarding it leaves the second.
    const again = close.runQuitFlow();
    await settle();
    expect(close.currentTabToSave.value?.tab.fileName).toBe('c2.md');
    close.handleDiscard();
    await settle();
    expect(close.currentTabToSave.value?.tab.fileName).toBe('c3.md');
    close.handleCancel();
    await again;
    expect(names()).toEqual(['c3.md']);
  });
});

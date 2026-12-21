import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import SplitContainer from '../../components/SplitContainer.vue';
import { useSplitView } from '../../composables/useSplitView';
import { createDefaultSplitViewState } from '../../types/pane';

const mocks = vi.hoisted(() => ({
  dropOutside: null as null | ((tabId: string, paneId: string, filePath: string | null) => Promise<void>),
  writeTextFile: vi.fn(),
  transferTabToWindow: vi.fn(async () => {}),
  createNewWindow: vi.fn(async () => 'window-1'),
}));

vi.mock('@tauri-apps/plugin-fs', () => ({ writeTextFile: mocks.writeTextFile }));
vi.mock('../../composables/useTabDrag', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../composables/useTabDrag')>();
  return {
    ...actual,
    useTabDrag: () => ({
      ...actual.useTabDrag(),
      setOnDropOutside: (cb: typeof mocks.dropOutside) => { mocks.dropOutside = cb; },
    }),
  };
});
vi.mock('../../composables/useWindowManager', () => ({
  useWindowManager: () => ({
    createNewWindow: mocks.createNewWindow,
    closeCurrentWindow: vi.fn(async () => {}),
    unregisterOpenFile: vi.fn(async () => {}),
    getAllWindows: vi.fn(async () => ['main', 'window-2']),
    getCurrentWindowLabel: vi.fn(async () => 'main'),
    transferTabToWindow: mocks.transferTabToWindow,
  }),
}));

const { splitState, createTab } = useSplitView();
let wrapper: VueWrapper | undefined;

function mountWithTab(hasChanges: boolean, saveTabForTransfer?: (paneId: string, tabId: string) => Promise<boolean>) {
  createTab('left', '/docs/a.md', '<p>content</p>', 'a.md');
  const pane = splitState.value.panes.find(p => p.id === 'left')!;
  const tab = pane.tabs[pane.tabs.length - 1];
  tab.hasChanges = hasChanges;
  wrapper = mount(SplitContainer, { props: { showIndex: false, ...(saveTabForTransfer ? { saveTabForTransfer } : {}) }, attachTo: document.body });
  return tab;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  splitState.value = createDefaultSplitViewState();
  mocks.dropOutside = null;
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.unstubAllGlobals();
});

describe('moving a tab to another window', () => {
  it('does not write a tab that has no unsaved changes', async () => {
    const tab = mountWithTab(false);
    await nextTick();
    await mocks.dropOutside!(tab.id, 'left', '/docs/a.md');

    expect(mocks.writeTextFile).not.toHaveBeenCalled();
    expect(mocks.transferTabToWindow).toHaveBeenCalledWith('/docs/a.md', 'main', 'window-2');
  });

  it('saves unsaved changes through the regular save path before the transfer, and never writes itself', async () => {
    const save = vi.fn(async () => true);
    const tab = mountWithTab(true, save);
    await nextTick();
    await mocks.dropOutside!(tab.id, 'left', '/docs/a.md');

    expect(save).toHaveBeenCalledWith('left', tab.id);
    expect(mocks.writeTextFile).not.toHaveBeenCalled();
    expect(mocks.transferTabToWindow).toHaveBeenCalledTimes(1);
  });

  it('keeps the tab in place when the save was declined (for example on a disk conflict)', async () => {
    const save = vi.fn(async () => false);
    const tab = mountWithTab(true, save);
    await nextTick();
    await mocks.dropOutside!(tab.id, 'left', '/docs/a.md');

    expect(mocks.writeTextFile).not.toHaveBeenCalled();
    expect(mocks.transferTabToWindow).not.toHaveBeenCalled();
    expect(mocks.createNewWindow).not.toHaveBeenCalled();
    expect(splitState.value.panes.find(p => p.id === 'left')!.tabs.some(t => t.id === tab.id)).toBe(true);
    expect(tab.hasChanges).toBe(true);
  });

  it('keeps the tab in place when the save fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const save = vi.fn(async () => { throw new Error('disk full'); });
    const tab = mountWithTab(true, save);
    await nextTick();
    await mocks.dropOutside!(tab.id, 'left', '/docs/a.md');

    expect(mocks.transferTabToWindow).not.toHaveBeenCalled();
    expect(tab.hasChanges).toBe(true);
    log.mockRestore();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { Tab } from '../../composables/useTabs';
import { useCloseConfirmation } from '../../composables/useCloseConfirmation';
import { useFileOperations, type UseFileOperationsOptions } from '../../composables/useFileOperations';

const mocks = vi.hoisted(() => ({
  write: vi.fn(), read: vi.fn(), rename: vi.fn(), remove: vi.fn(), stat: vi.fn(),
  exit: vi.fn(), save: vi.fn(),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ onCloseRequested: vi.fn() }) }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  writeTextFile: mocks.write, readTextFile: mocks.read, rename: mocks.rename, remove: mocks.remove, stat: mocks.stat,
}));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: mocks.exit }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mocks.save, open: vi.fn() }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => false) }));

const OLD = '# Title\r\n\r\nold\r\n';

function harness(fileOptions: Partial<UseFileOperationsOptions> = {}) {
  const tabs = ref<Tab[]>([{
    id: 'target', filePath: '/test/file.md', fileName: 'file.md', hasChanges: true,
    originalMarkdown: OLD, sourceMarkdown: OLD,
    content: '<h1>Title</h1><p>old</p>', scrollTop: 0,
  }]);
  const activeTabId = ref('target');
  const raw = ref('# Title\n\nnew  \n\n');
  const files = useFileOperations({
    tabs, activeTabId, activeTab: { value: tabs.value[0] } as never,
    findTabByFilePath: () => undefined, findTabByImageSource: () => undefined,
    createNewTab: () => 'x', switchToTab: async () => {},
    getEditorHtml: () => '<p></p>', getMarkdownOverride: () => raw.value, setEditorContent: () => {},
    ...fileOptions,
  });
  const close = useCloseConfirmation({ tabs, activeTabId, getMarkdownOverride: () => raw.value,
    getEditorHtml: () => '<p></p>', switchToTab: async () => {}, saveTab: files.saveTabToPath });
  close.currentTabToSave.value = { tab: tabs.value[0], index: 0 };
  return { tabs, raw, close };
}

describe('window-close Markdown save', () => {
  let disk = OLD;
  beforeEach(() => {
    vi.clearAllMocks();
    disk = OLD;
    mocks.write.mockResolvedValue(undefined);
    mocks.rename.mockResolvedValue(undefined);
    mocks.remove.mockResolvedValue(undefined);
    mocks.stat.mockRejectedValue(new Error('no stat'));
    mocks.read.mockImplementation(async (path: string) => path.endsWith('.tmp') ? mocks.write.mock.lastCall?.[1] : disk);
  });

  it('saves raw code with the disk EOL and trailing whitespace, then advances both baselines', async () => {
    const { tabs, close } = harness();
    await close.handleSave();
    const expected = '# Title\r\n\r\nnew  \r\n\r\n';
    expect(mocks.write).toHaveBeenCalledWith(expect.stringMatching(/^\/test\/\.file\.md\.[0-9a-f]{32}\.tmp$/), expected, expect.objectContaining({ createNew: true }));
    expect(mocks.rename).toHaveBeenCalledWith(mocks.write.mock.calls[0][0], '/test/file.md');
    expect(tabs.value[0]).toMatchObject({ originalMarkdown: expected, sourceMarkdown: expected, hasChanges: false });
    expect(mocks.exit).toHaveBeenCalledWith(0);
  });

  it('keeps the close prompt and newer edits when the user types during the write', async () => {
    const { tabs, raw, close } = harness();
    mocks.write.mockImplementationOnce(async () => { raw.value += 'newer'; });
    await close.handleSave();
    expect(tabs.value[0].hasChanges).toBe(true);
    expect(tabs.value[0].originalMarkdown).toBe('# Title\r\n\r\nnew  \r\n\r\n');
    expect(tabs.value[0].sourceMarkdown).toBe('# Title\r\n\r\nold\r\n');
    expect(mocks.exit).not.toHaveBeenCalled();
    expect(close.currentTabToSave.value).not.toBeNull();
  });

  it('does not advance either baseline or close the window after a failed write', async () => {
    const { tabs, close } = harness();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.write.mockRejectedValueOnce(new Error('disk full'));
    await close.handleSave();
    expect(tabs.value[0]).toMatchObject({ originalMarkdown: '# Title\r\n\r\nold\r\n', sourceMarkdown: '# Title\r\n\r\nold\r\n', hasChanges: true });
    expect(mocks.exit).not.toHaveBeenCalled();
    log.mockRestore();
  });

  describe('file changed on disk since it was opened', () => {
    const changedOnDisk = '# Title\n\nchanged elsewhere\n';

    it('asks before writing and writes nothing when the user cancels', async () => {
      disk = changedOnDisk;
      const onPreSaveConflict = vi.fn(async () => 'cancel' as const);
      const { tabs, close } = harness({ onPreSaveConflict });
      await close.handleSave();
      expect(onPreSaveConflict).toHaveBeenCalledWith('/test/file.md', changedOnDisk, expect.any(String));
      expect(mocks.write).not.toHaveBeenCalled();
      expect(mocks.rename).not.toHaveBeenCalled();
      expect(tabs.value[0].hasChanges).toBe(true);
      expect(mocks.exit).not.toHaveBeenCalled();
      expect(close.currentTabToSave.value).not.toBeNull();
    });

    it('overwrites only after the user chooses to', async () => {
      disk = changedOnDisk;
      const onPreSaveConflict = vi.fn(async () => 'save' as const);
      const { tabs, close } = harness({ onPreSaveConflict });
      await close.handleSave();
      expect(mocks.rename).toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), '/test/file.md');
      expect(tabs.value[0].hasChanges).toBe(false);
      expect(mocks.exit).toHaveBeenCalledWith(0);
    });
  });
});

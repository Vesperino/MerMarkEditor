import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ref, computed } from 'vue';
import type { Tab } from '../../composables/useTabs';

const disk = new Map<string, string>();
const writes: Array<{ path: string; opts: unknown }> = [];
const renames: Array<{ from: string; to: string }> = [];

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: async (p: string) => {
    if (!disk.has(p)) throw new Error('ENOENT');
    return disk.get(p)!;
  },
  writeTextFile: async (p: string, data: string, opts: unknown) => {
    writes.push({ path: p, opts });
    disk.set(p, data);
  },
  rename: async (from: string, to: string) => {
    renames.push({ from, to });
    disk.set(to, disk.get(from)!);
    disk.delete(from);
  },
  remove: async (p: string) => { disk.delete(p); },
  stat: async () => { throw new Error('ENOENT'); },
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../../utils/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/platform')>()),
  isMacPlatform: () => false,
}));

import { useFileOperations } from '../../composables/useFileOperations';
import { captureMarkdownSave } from '../../utils/markdown-save';

const makeTab = (id: string, filePath: string, extra: Partial<Tab> = {}): Tab => ({
  id,
  filePath,
  fileName: filePath.split('/').pop()!,
  content: '<p></p>',
  hasChanges: true,
  scrollTop: 0,
  originalMarkdown: '# on disk',
  sourceMarkdown: '# on disk',
  ...extra,
});

const setup = (tabsList: Tab[], activeId: string, extra: Record<string, unknown> = {}) => {
  const tabs = ref<Tab[]>(tabsList);
  const activeTabId = ref(activeId);
  return useFileOperations({
    tabs,
    activeTabId,
    activeTab: computed(() => tabs.value.find(t => t.id === activeTabId.value) ?? tabs.value[0]),
    findTabByFilePath: () => undefined,
    findTabByImageSource: () => undefined,
    createNewTab: vi.fn(() => 'x'),
    switchToTab: vi.fn(async () => {}),
    getEditorHtml: () => '<p>live editor of the active tab</p>',
    getMarkdownOverride: () => null,
    setEditorContent: vi.fn(),
    ...extra,
  } as never);
};

beforeEach(() => {
  disk.clear();
  writes.length = 0;
  renames.length = 0;
});

describe('unattended save (autosave)', () => {
  it('writes through an exclusive temp file and renames it over the target', async () => {
    disk.set('/d/a.md', '# on disk');
    const tab = makeTab('t1', '/d/a.md', { pendingMarkdown: '# edited' });
    const ops = setup([tab], 'other');
    const ok = await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }));

    expect(ok).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toMatch(/^\/d\/a\.md\.[0-9a-f]{32}\.tmp$/);
    expect(writes[0].opts).toMatchObject({ createNew: true });
    expect(renames).toEqual([{ from: writes[0].path, to: '/d/a.md' }]);
    expect(disk.get('/d/a.md')).toBe('# edited');
    expect(tab.originalMarkdown).toBe('# edited');
  });

  it('does not overwrite a file that changed on disk and keeps the tab dirty, without any dialog', async () => {
    disk.set('/d/a.md', '# changed by another program');
    const onPreSaveConflict = vi.fn(async () => 'save' as const);
    const tab = makeTab('t1', '/d/a.md');
    const ops = setup([tab], 't1', { onPreSaveConflict });
    const ok = await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }));

    expect(ok).toBe(false);
    expect(writes).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(onPreSaveConflict).not.toHaveBeenCalled();
    expect(disk.get('/d/a.md')).toBe('# changed by another program');
    expect(tab.hasChanges).toBe(true);
    expect(tab.originalMarkdown).toBe('# on disk');
  });

  it('also guards a document that was loaded empty', async () => {
    disk.set('/d/a.md', '# written by another program');
    const tab = makeTab('t1', '/d/a.md', { originalMarkdown: '', sourceMarkdown: '' });
    const ops = setup([tab], 't1');
    expect(await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }))).toBe(false);
    expect(writes).toHaveLength(0);
    expect(disk.get('/d/a.md')).toBe('# written by another program');
  });

  it('does not compare a never-loaded document (null) with the disk', async () => {
    disk.set('/d/a.md', '# existing');
    const tab = makeTab('t1', '/d/a.md', { originalMarkdown: null, sourceMarkdown: undefined });
    const ops = setup([tab], 't1');
    expect(await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# new' }))).toBe(true);
    expect(disk.get('/d/a.md')).toBe('# new');
  });

  it('skips the write when there is no conflict handler registered either', async () => {
    disk.set('/d/a.md', '# changed by another program');
    const tab = makeTab('t1', '/d/a.md');
    const ops = setup([tab], 't1');
    expect(await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }))).toBe(false);
    expect(writes).toHaveLength(0);
  });

  it('treats line-ending differences alone as unchanged', async () => {
    disk.set('/d/a.md', '# on disk\r\n');
    const tab = makeTab('t1', '/d/a.md', { originalMarkdown: '# on disk\n' });
    const ops = setup([tab], 't1');
    expect(await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }))).toBe(true);
  });

  it('clears the dirty flag after a successful save', async () => {
    disk.set('/d/a.md', '# on disk');
    const tab = makeTab('t1', '/d/a.md', { pendingMarkdown: '# edited' });
    const ops = setup([tab], 'other');
    await ops.autoSaveTabToPath(tab, '/d/a.md', captureMarkdownSave(tab, { markdown: '# edited' }));
    expect(tab.hasChanges).toBe(false);
  });
});

describe('saving a tab that is not the active one', () => {
  it('writes that tab\'s own content to that tab\'s file', async () => {
    disk.set('/d/a.md', '# on disk');
    disk.set('/d/b.md', '# b on disk');
    const active = makeTab('t-active', '/d/a.md', { pendingMarkdown: '# active edit' });
    const dragged = makeTab('t-dragged', '/d/b.md', { originalMarkdown: '# b on disk', sourceMarkdown: '# b on disk', pendingMarkdown: '# dragged edit' });
    const ops = setup([active, dragged], 't-active');

    const ok = await ops.saveTabToPath(dragged, '/d/b.md', captureMarkdownSave(dragged, { markdown: '# dragged edit' }));

    expect(ok).toBe(true);
    expect(disk.get('/d/b.md')).toBe('# dragged edit');
    expect(disk.get('/d/a.md')).toBe('# on disk');
    expect(dragged.hasChanges).toBe(false);
    expect(active.hasChanges).toBe(true);
  });
});

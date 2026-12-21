import { describe, it, expect, vi, beforeEach } from 'vitest';

const fsm = vi.hoisted(() => ({
  entries: new Map<string, 'file' | 'link' | 'dir'>(),
  writes: [] as Array<{ path: string; opts: unknown }>,
  removed: [] as string[],
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  writeTextFile: async (path: string, _d: string, opts: { createNew?: boolean }) => {
    if (opts?.createNew && fsm.entries.has(path)) throw new Error('exists');
    fsm.writes.push({ path, opts });
    fsm.entries.set(path, 'file');
  },
  lstat: async (path: string) => {
    const k = fsm.entries.get(path);
    if (!k) throw new Error('not found');
    return { isFile: k === 'file', isDirectory: k === 'dir', isSymlink: k === 'link', size: 1 };
  },
  remove: async (path: string) => { fsm.removed.push(path); fsm.entries.delete(path); },
  readTextFile: vi.fn(),
}));
vi.mock('../../composables/useAiSnapshots', () => ({
  useAiSnapshots: () => ({ loadFor: async () => {}, create: async () => {} }),
}));

import { useAiApply } from '../../composables/useAiApply';

const ctx = { docPath: '/d/doc.md', currentContent: 'old', selectionRange: null, sessionId: null, snapshotsKeep: 3 };
const run = () => useAiApply().prepare({ kind: 'replace', payload: 'new' } as never, ctx);

describe('useAiApply.prepare staging', () => {
  beforeEach(() => { fsm.entries.clear(); fsm.writes.length = 0; fsm.removed.length = 0; });

  it('stages the content at the document\'s staging path, created exclusively', async () => {
    const a = await run();
    expect(a.ok).toBe(true);
    expect(a.tmpPath).toBe('/d/doc.md.mermark-ai.tmp');
    expect(fsm.writes[0].opts).toMatchObject({ createNew: true });
  });

  it('replaces a leftover regular file at that name and keeps a single staging file', async () => {
    fsm.entries.set('/d/doc.md.mermark-ai.tmp', 'file');
    const a = await run();
    expect(a.ok).toBe(true);
    expect(fsm.removed).toEqual(['/d/doc.md.mermark-ai.tmp']);
    expect([...fsm.entries.keys()]).toEqual(['/d/doc.md.mermark-ai.tmp']);
  });

  it('removes a link at that name (not what it points to) before creating the file', async () => {
    fsm.entries.set('/d/doc.md.mermark-ai.tmp', 'link');
    const a = await run();
    expect(a.ok).toBe(true);
    expect(fsm.removed).toEqual(['/d/doc.md.mermark-ai.tmp']);
    expect(fsm.entries.get('/d/doc.md.mermark-ai.tmp')).toBe('file');
  });

  it('fails cleanly when the name can not be freed', async () => {
    fsm.entries.set('/d/doc.md.mermark-ai.tmp', 'dir');
    const fs = await import('@tauri-apps/plugin-fs');
    // removal of a non-empty directory is refused by the real fs
    vi.spyOn(fs, 'remove').mockRejectedValueOnce(new Error('not empty'));
    const a = await run();
    expect(a.ok).toBe(false);
    expect(fsm.entries.get('/d/doc.md.mermark-ai.tmp')).toBe('dir');
  });
});

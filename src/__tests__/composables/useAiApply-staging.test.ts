import { describe, it, expect, vi } from 'vitest';

const writes: Array<{ path: string; opts: unknown }> = [];
vi.mock('@tauri-apps/plugin-fs', () => ({
  writeTextFile: async (path: string, _d: string, opts: unknown) => { writes.push({ path, opts }); },
  remove: vi.fn(),
}));
vi.mock('../../composables/useAiSnapshots', () => ({
  useAiSnapshots: () => ({ loadFor: async () => {}, create: async () => {} }),
}));

import { useAiApply } from '../../composables/useAiApply';

describe('useAiApply.prepare', () => {
  it('stages the new content in a new, exclusively created, unpredictable sibling file', async () => {
    const apply = useAiApply();
    const ctx = { docPath: '/d/doc.md', currentContent: 'old', selectionRange: null, sessionId: null, snapshotsKeep: 3 };
    const a = await apply.prepare({ kind: 'replace', payload: 'new' } as never, ctx);
    const b = await apply.prepare({ kind: 'replace', payload: 'new' } as never, ctx);

    expect(a.ok).toBe(true);
    expect(a.tmpPath).toMatch(/^\/d\/\.doc\.md\.[0-9a-f]{32}\.mermark-ai\.tmp$/);
    expect(a.tmpPath).not.toBe(b.tmpPath);
    expect(writes[0].opts).toMatchObject({ createNew: true });
  });
});

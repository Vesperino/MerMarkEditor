import { describe, it, expect, vi, beforeEach } from 'vitest';

const st = vi.hoisted(() => ({
  info: null as null | { isFile: boolean; isDirectory: boolean; isSymlink: boolean; size: number },
  statError: false,
  reads: [] as string[],
  removed: [] as string[],
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  lstat: async () => { if (st.statError || !st.info) throw new Error('x'); return st.info; },
  readTextFile: async (p: string) => { st.reads.push(p); return 'staged'; },
  remove: async (p: string) => { st.removed.push(p); },
  writeTextFile: vi.fn(),
}));

import { readAiStagingCopy, MAX_AI_STAGING_BYTES } from '../../utils/ai-staging';

const file = { isFile: true, isDirectory: false, isSymlink: false, size: 10 };

describe('readAiStagingCopy', () => {
  beforeEach(() => { st.info = null; st.statError = false; st.reads.length = 0; st.removed.length = 0; });

  it('returns the content of a regular file', async () => {
    st.info = file;
    expect(await readAiStagingCopy('/d/doc.md')).toEqual({ path: '/d/doc.md.mermark-ai.tmp', content: 'staged' });
  });
  it('accepts a file exactly at the size cap', async () => {
    st.info = { ...file, size: MAX_AI_STAGING_BYTES };
    expect(await readAiStagingCopy('/d/doc.md')).not.toBeNull();
  });
  it.each([
    ['link', { isFile: false, isDirectory: false, isSymlink: true, size: 10 }],
    ['link reported as file', { isFile: true, isDirectory: false, isSymlink: true, size: 10 }],
    ['directory', { isFile: false, isDirectory: true, isSymlink: false, size: 0 }],
    ['oversize', { ...file, size: MAX_AI_STAGING_BYTES + 1 }],
  ])('does not read a %s', async (_n, info) => {
    st.info = info;
    expect(await readAiStagingCopy('/d/doc.md')).toBeNull();
    expect(st.reads).toEqual([]);
    expect(st.removed).toEqual([]);
  });
  it('does not read when stat fails', async () => {
    st.statError = true;
    expect(await readAiStagingCopy('/d/doc.md')).toBeNull();
    expect(st.reads).toEqual([]);
  });
});

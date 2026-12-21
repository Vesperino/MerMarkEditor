import { describe, it, expect, vi, beforeEach } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const plat = vi.hoisted(() => ({ mac: false, linux: false }));
const fsMock = vi.hoisted(() => ({ writes: [] as string[], data: new Map<string, string>() }));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: async (p: string) => fsMock.data.get(p) ?? '',
  writeTextFile: async (p: string, d: string) => { fsMock.writes.push(p); fsMock.data.set(p, d); },
  rename: async () => {},
  remove: async () => {},
  stat: async () => { throw new Error('ENOENT'); },
  exists: async () => false,
}));
vi.mock('../../utils/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/platform')>()),
  isMacPlatform: () => plat.mac,
  isLinuxPlatform: () => plat.linux,
}));

import { hasHiddenSegment, usesScopedSave, rememberHiddenDocument } from '../../utils/hidden-documents';
import { writeDocumentAtomically } from '../../utils/atomic-write';
import { aiStagingPath } from '../../utils/ai-staging';

beforeEach(() => { plat.mac = false; plat.linux = false; invokeMock.mockReset(); fsMock.writes.length = 0; });

describe('hasHiddenSegment', () => {
  it.each([
    ['/h/.a.md', true], ['/h/.n/a.md', true], ['/h/.one/.two/a.md', true], ['/h/a/.b/c/d.md', true],
    ['/h/a.md', false], ['/h/a/b.md', false], ['/h/./a.md', false], ['/h/../a.md', false], ['/h/a.b.md', false],
  ])('%s -> %s', (path, expected) => expect(hasHiddenSegment(path)).toBe(expected));
});

describe('save routing', () => {
  it('uses the application save for hidden paths on Linux only', () => {
    plat.linux = true;
    expect(usesScopedSave('/h/.n/a.md')).toBe(true);
    expect(usesScopedSave('/h/.a.md')).toBe(true);
    expect(usesScopedSave('/h/a.md')).toBe(false);
  });
  it('never uses it on Windows, and keeps using it for everything on macOS', () => {
    expect(usesScopedSave('C:\\h\\.n\\a.md')).toBe(false);
    plat.mac = true;
    expect(usesScopedSave('/h/a.md')).toBe(true);
    expect(usesScopedSave('/h/.a.md')).toBe(true);
  });
  it('writeDocumentAtomically hands a hidden document on Linux to the application save', async () => {
    plat.linux = true;
    invokeMock.mockResolvedValue(true);
    await writeDocumentAtomically('/h/.n/a.md', 'x');
    expect(invokeMock).toHaveBeenCalledWith('save_scoped_document', { filePath: '/h/.n/a.md', content: 'x' });
    expect(fsMock.writes).toEqual([]);
  });
  it('a visible document on Linux and any document on Windows stay on the file-system path', async () => {
    plat.linux = true;
    await writeDocumentAtomically('/h/a.md', 'x');
    plat.linux = false;
    await writeDocumentAtomically('C:\\h\\.n\\a.md', 'x');
    expect(invokeMock).not.toHaveBeenCalled();
    expect(fsMock.writes).toHaveLength(2);
  });
});

describe('rememberHiddenDocument', () => {
  it('asks once per hidden document on Linux', async () => {
    plat.linux = true;
    invokeMock.mockResolvedValue(true);
    await rememberHiddenDocument('/h/.r/a.md');
    await rememberHiddenDocument('/h/.r/a.md');
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('remember_hidden_document', { filePath: '/h/.r/a.md' });
  });
  it('does nothing for visible paths, on Windows or on macOS', async () => {
    plat.linux = true;
    await rememberHiddenDocument('/h/v.md');
    plat.linux = false;
    await rememberHiddenDocument('/h/.x/a.md');
    plat.mac = true;
    await rememberHiddenDocument('/h/.y/a.md');
    expect(invokeMock).not.toHaveBeenCalled();
  });
  it('is quiet when the application refuses or fails', async () => {
    plat.linux = true;
    invokeMock.mockRejectedValueOnce(new Error('x'));
    await expect(rememberHiddenDocument('/h/.z/a.md')).resolves.toBeUndefined();
  });
});

describe('staging path of a hidden document', () => {
  it('is the fixed sibling name the application grants', () => {
    expect(aiStagingPath('/h/.n/a.md')).toBe('/h/.n/a.md.mermark-ai.tmp');
    expect(aiStagingPath('/h/.a.md')).toBe('/h/.a.md.mermark-ai.tmp');
  });
});

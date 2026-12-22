import { describe, it, expect, vi, beforeEach } from 'vitest';

const fsMock = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: [] as Array<{ path: string; opts: unknown }>,
  failRename: false,
  mode: null as number | null,
}));
const invokeMock = vi.hoisted(() => vi.fn());
const macMock = vi.hoisted(() => ({ mac: false }));

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: async (p: string) => fsMock.files.get(p) ?? '',
  writeTextFile: async (p: string, d: string, o: unknown) => { fsMock.writes.push({ path: p, opts: o }); fsMock.files.set(p, d); },
  rename: async (a: string, b: string) => {
    if (fsMock.failRename) throw new Error('rename failed');
    fsMock.files.set(b, fsMock.files.get(a)!); fsMock.files.delete(a);
  },
  remove: async (p: string) => { fsMock.files.delete(p); },
  stat: async () => { if (fsMock.mode === null) throw new Error('ENOENT'); return { mode: fsMock.mode }; },
  exists: async (p: string) => fsMock.files.has(p),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('../../utils/platform', async importOriginal => ({
  ...(await importOriginal<typeof import('../../utils/platform')>()),
  isMacPlatform: () => macMock.mac,
}));

import { atomicWriteText, writeDocumentAtomically, uniqueTempPath } from '../../utils/atomic-write';

beforeEach(() => {
  fsMock.files.clear(); fsMock.writes.length = 0; fsMock.failRename = false; fsMock.mode = null;
  macMock.mac = false; invokeMock.mockReset();
});

describe('atomicWriteText', () => {
  it('writes an exclusive, random temp file next to the target and renames it', async () => {
    await atomicWriteText('/d/f.md', 'new');
    expect(fsMock.writes[0].path).toMatch(/^\/d\/f\.md\.[0-9a-f]{32}\.tmp$/);
    expect(fsMock.writes[0].opts).toEqual({ createNew: true });
    expect(fsMock.files.get('/d/f.md')).toBe('new');
    expect([...fsMock.files.keys()]).toEqual(['/d/f.md']);
  });
  it('carries the file mode over', async () => {
    fsMock.mode = 0o100640;
    await atomicWriteText('/d/f.md', 'x');
    expect(fsMock.writes[0].opts).toEqual({ createNew: true, mode: 0o640 });
  });
  it('removes the temp file and rethrows when the rename fails', async () => {
    fsMock.failRename = true;
    await expect(atomicWriteText('/d/f.md', 'x')).rejects.toThrow('rename failed');
    expect(fsMock.files.size).toBe(0);
  });
  it('keeps Windows separators', () => {
    expect(uniqueTempPath('C:\\d\\f.md')).toMatch(/^C:\\d\\f\.md\.[0-9a-f]{32}\.tmp$/);
  });
  it('names the temp file after the document itself, without an added leading dot', () => {
    for (const doc of ['/d/f.md', '/d/.hidden.md', 'C:\\d\\f.md']) {
      const cut = Math.max(doc.lastIndexOf('/'), doc.lastIndexOf('\\')) + 1;
      const tmp = uniqueTempPath(doc);
      expect(tmp.slice(0, cut)).toBe(doc.slice(0, cut));
      expect(tmp.slice(cut).startsWith(doc.slice(cut) + '.')).toBe(true);
    }
    expect(uniqueTempPath('/d/f.md').split('/').pop()!.startsWith('.')).toBe(false);
    expect(uniqueTempPath('/d/f.md', 'mermark-ai.tmp')).toMatch(/^\/d\/f\.md\.[0-9a-f]{32}\.mermark-ai\.tmp$/);
  });
  it('warns, but still saves, when the mode of an existing file cannot be read', async () => {
    fsMock.files.set('/d/f.md', 'old');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await atomicWriteText('/d/f.md', 'new');
    expect(warn).toHaveBeenCalled();
    expect(fsMock.files.get('/d/f.md')).toBe('new');
    warn.mockRestore();
  });
  it('does not warn for a new file', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await atomicWriteText('/d/new.md', 'x');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
  it('uses the scoped native save on macOS when it handles the file', async () => {
    macMock.mac = true;
    invokeMock.mockResolvedValue(true);
    await writeDocumentAtomically('/d/f.md', 'x');
    expect(invokeMock).toHaveBeenCalledWith('save_scoped_document', { filePath: '/d/f.md', content: 'x' });
    expect(fsMock.writes).toHaveLength(0);
  });
});

describe('uniqueTempPath with long names', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  const leaf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

  it('keeps the usual form for a short name', () => {
    expect(uniqueTempPath('/d/f.md')).toMatch(/^\/d\/f\.md\.[0-9a-f]{32}\.tmp$/);
  });

  it('keeps a name that still fits in full (255 bytes in total)', () => {
    const name = `${'a'.repeat(218 - 3)}.md`;
    const temp = leaf(uniqueTempPath(`/d/${name}`));
    expect(temp.startsWith(`${name}.`)).toBe(true);
    expect(bytes(temp)).toBe(255);
  });

  it('cuts a 255-byte ASCII name so the temp name is at most 255 bytes and still starts with it', () => {
    const name = `${'a'.repeat(252)}.md`;
    const temp = leaf(uniqueTempPath(`/d/${name}`));
    expect(bytes(temp)).toBeLessThanOrEqual(255);
    expect(temp).toMatch(/^a+\.[0-9a-f]{32}\.tmp$/);
    expect(name.startsWith(temp.slice(0, temp.length - 37))).toBe(true);
    expect(uniqueTempPath(`/d/${name}`)).not.toBe(uniqueTempPath(`/d/${name}`));
  });

  it.each(['/d/', 'C:\\docs\\'])('stays in the same folder (%s)', dir => {
    const temp = uniqueTempPath(`${dir}${'b'.repeat(300)}.md`);
    expect(temp.startsWith(dir)).toBe(true);
    expect(temp.slice(dir.length)).not.toMatch(/[\\/]/);
  });

  it('never splits a multibyte character at the boundary', () => {
    for (const unit of ['é', '日', '😀']) {
      for (let pad = 0; pad < 4; pad++) {
        const name = `${'a'.repeat(pad)}${unit.repeat(120)}.md`;
        const temp = leaf(uniqueTempPath(`/d/${name}`));
        expect(bytes(temp)).toBeLessThanOrEqual(255);
        const core = temp.slice(0, temp.length - 37);
        expect(core).not.toContain('\uFFFD');
        expect(name.startsWith(core)).toBe(true);
        expect(bytes(temp)).toBeGreaterThan(255 - bytes(unit));
      }
    }
  });

  it('counts the suffix when it is not the default', () => {
    const temp = leaf(uniqueTempPath(`/d/${'c'.repeat(300)}.md`, 'partial'));
    expect(bytes(temp)).toBe(255);
    expect(temp.endsWith('.partial')).toBe(true);
  });
});

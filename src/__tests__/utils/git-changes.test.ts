import { describe, expect, it } from 'vitest';
import { defaultSelection, orderedSelection } from '../../utils/git-changes';
import type { GitChange } from '../../services/gitClient';

const c = (path: string, code = 'M', root = '/repo'): GitChange => ({
  path,
  origPath: null,
  code,
  absPath: `${root}/${path}`,
});

describe('defaultSelection', () => {
  const changes = [c('a.md'), c('b.md'), c('docs/'), c('x.md', 'U'), c('new.md', '?')];

  it('ticks nothing when nothing was saved from the editor', () => {
    expect(defaultSelection(changes, [], false).size).toBe(0);
  });

  it('ticks only the files saved from the editor', () => {
    const sel = defaultSelection(changes, ['/repo/b.md', '/repo/other.md'], false);
    expect([...sel]).toEqual(['b.md']);
  });

  it('matches Windows-style separators', () => {
    const sel = defaultSelection([c('a.md', 'M', 'C:/repo')], ['C:\\repo\\a.md'], false);
    expect([...sel]).toEqual(['a.md']);
  });

  it('is case-insensitive only when asked to be', () => {
    expect(defaultSelection([c('a.md', 'M', 'C:/Repo')], ['c:/repo/A.md'], true).size).toBe(1);
    expect(defaultSelection([c('a.md', 'M', 'C:/Repo')], ['c:/repo/A.md'], false).size).toBe(0);
  });

  it('ticks an untracked folder when a file inside it was saved', () => {
    expect([...defaultSelection(changes, ['/repo/docs/d.md'], false)]).toEqual(['docs/']);
    expect(defaultSelection(changes, ['/repo/docs-other/d.md'], false).size).toBe(0);
  });

  it('never ticks a conflicted file', () => {
    expect(defaultSelection(changes, ['/repo/x.md'], false).size).toBe(0);
  });
});

describe('orderedSelection', () => {
  it('keeps list order, drops unknown paths and conflicted files', () => {
    const changes = [c('a.md'), c('b.md'), c('x.md', 'U')];
    expect(orderedSelection(changes, new Set(['b.md', 'a.md', 'x.md', 'gone.md']))).toEqual(['a.md', 'b.md']);
  });
});

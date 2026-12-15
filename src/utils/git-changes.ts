import type { GitChange } from '../services/gitClient';

/** Windows and macOS file systems are case-insensitive by default. */
function caseInsensitiveFs(): boolean {
  return typeof navigator !== 'undefined' && /win|mac/i.test(navigator.platform || '');
}

function key(path: string, insensitive: boolean): string {
  const p = path.replace(/\\/g, '/');
  return insensitive ? p.toLowerCase() : p;
}

/**
 * Which changed files are ticked when the commit dialog opens: only the ones
 * saved from MerMark in this session. Everything else stays unticked, and
 * unmerged files can never be ticked.
 */
export function defaultSelection(
  changes: GitChange[],
  savedPaths: Iterable<string>,
  insensitive: boolean = caseInsensitiveFs(),
): Set<string> {
  const saved = [...savedPaths].map((p) => key(p, insensitive));
  const savedSet = new Set(saved);
  const selected = new Set<string>();
  for (const change of changes) {
    if (change.code === 'U') continue;
    const abs = key(change.absPath, insensitive);
    const hit = change.path.endsWith('/')
      ? saved.some((s) => s.startsWith(abs.endsWith('/') ? abs : `${abs}/`))
      : savedSet.has(abs);
    if (hit) selected.add(change.path);
  }
  return selected;
}

/** Selected paths in the order of the change list (what is sent to `git_commit`). */
export function orderedSelection(changes: GitChange[], selected: Set<string>): string[] {
  return changes.filter((c) => c.code !== 'U' && selected.has(c.path)).map((c) => c.path);
}

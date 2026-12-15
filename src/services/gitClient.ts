import { invoke } from '@tauri-apps/api/core';

/** One changed file in the workspace folder, as reported by `git status`. */
export interface GitChange {
  /** Relative to the repository root, `/`-separated. Untracked folders end with `/`. */
  path: string;
  /** Previous path of a staged rename/copy. */
  origPath: string | null;
  /** M modified, A added, D deleted, R renamed, C copied, T type change, U unmerged, ? untracked. */
  code: string;
  /** Absolute path, used to match the files saved from the editor. */
  absPath: string;
}

export interface GitContext {
  repoRoot: string;
  currentBranch: string;
  branches: string[];
  trackingBranch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  operationInProgress: boolean;
  changes: GitChange[];
  /** True when the workspace has more changed files than the list shows. */
  changesTruncated: boolean;
}

export type GitSyncOutcome =
  | 'up_to_date'
  | 'pulled'
  | 'no_upstream'
  | 'behind_dirty'
  | 'behind_unsaved'
  | 'pull_failed';

export interface GitSyncResult {
  state: GitContext;
  outcome: GitSyncOutcome;
  /** Raw git output for `pull_failed`. */
  detail?: string;
}

/** Error rejected by every git command: a stable `code` plus optional raw git output. */
export interface GitError {
  code: string;
  detail?: string;
}

/** Normalizes whatever a rejected `invoke` carries into a `GitError`. */
export function toGitError(e: unknown): GitError {
  if (e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string') {
    const { code, detail } = e as { code: string; detail?: unknown };
    return { code, detail: typeof detail === 'string' ? detail : undefined };
  }
  return { code: 'unknown', detail: e instanceof Error ? e.message : String(e) };
}

export const gitClient = {
  /** Offline, read-only status. `null` when the folder is not a git repository. */
  getContext: (path: string): Promise<GitContext | null> =>
    invoke<GitContext | null>('git_get_context', { path }),

  checkoutBranch: (path: string, branch: string): Promise<GitContext> =>
    invoke<GitContext>('git_checkout_branch', { path, branch }),

  /** Fetch, then fast-forward when it is safe. Only called from the Sync button. */
  sync: (path: string, allowPull: boolean): Promise<GitSyncResult> =>
    invoke<GitSyncResult>('git_sync', { path, allowPull }),

  /** Commits exactly `files` (paths from `GitContext.changes`). Does not push. */
  commit: (path: string, message: string, files: string[]): Promise<GitContext> =>
    invoke<GitContext>('git_commit', { path, message, files }),

  /** Pushes the current branch. Only called from the Push button. */
  push: (path: string): Promise<GitContext> => invoke<GitContext>('git_push', { path }),
};

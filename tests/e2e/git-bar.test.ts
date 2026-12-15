import { test, expect } from '@playwright/test';
import { setupTauriMocks } from './helpers/tauri-mock';

/**
 * Regression coverage for the opt-in Git bar (branch dropdown, Sync, Commit…,
 * Push). The tests drive the REAL app UI in a browser against a scripted fake
 * of the `git_*` Tauri commands. No native shell and no real `git` process
 * are involved, so the rules the owner set can be locked down here:
 *   - the bar is off by default,
 *   - nothing touches the network or the repo until the user clicks,
 *   - a commit contains only the files the user ticked,
 *   - push is its own confirmed action.
 * The real git behaviour is covered by the Rust tests in src-tauri/src/git.rs.
 */

const file = (path: string) => ({ path, name: path.split('/').pop(), kind: 'file' });

interface GitChange { path: string; origPath: string | null; code: string; absPath: string }
interface GitContext {
  repoRoot: string;
  currentBranch: string;
  branches: string[];
  trackingBranch: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  operationInProgress: boolean;
  changes: GitChange[];
  changesTruncated: boolean;
}

function ctx(overrides: Partial<GitContext> = {}): GitContext {
  return {
    repoRoot: '/ws',
    currentBranch: 'dev',
    branches: ['main', 'dev'],
    trackingBranch: 'origin/dev',
    dirty: false,
    ahead: 0,
    behind: 0,
    operationInProgress: false,
    changes: [],
    changesTruncated: false,
    ...overrides,
  };
}

const dirtyCtx = (overrides: Partial<GitContext> = {}) => ctx({
  dirty: true,
  changes: [
    { path: 'b.md', origPath: null, code: 'M', absPath: '/ws/b.md' },
    { path: 'other.md', origPath: null, code: 'M', absPath: '/ws/other.md' },
    { path: 'new.md', origPath: null, code: '?', absPath: '/ws/new.md' },
  ],
  ...overrides,
});

/** Returned by a handler to make the IPC call reject, like a failing Tauri command. */
const reject = (error: unknown) => ({ __reject: error });

interface WorkspaceEntry { id: string; rootPath: string; name: string }

async function withGitMock(
  page: import('@playwright/test').Page,
  opts: {
    workspaces: WorkspaceEntry[];
    activeWorkspaceId: string;
    trees: Record<string, unknown>;
    initialFs: Record<string, string>;
    openFilePath: string;
    /** The Git bar is off by default; tests turn it on through the seeded settings. */
    gitBarEnabled?: boolean;
    handler: (cmd: string, args: Record<string, unknown>) => unknown | Promise<unknown>;
  },
) {
  await page.addInitScript((seed: { workspaces: WorkspaceEntry[]; activeWorkspaceId: string; gitBarEnabled: boolean }) => {
    const settings: Record<string, unknown> = {
      workspace: { openWorkspaces: seed.workspaces, activeWorkspaceId: seed.activeWorkspaceId, recentRoots: [], sidebarVisible: true },
      ai: { hasSeenFirstRun: true },
    };
    if (seed.gitBarEnabled) settings.gitBarEnabled = true;
    localStorage.setItem('mermark-settings', JSON.stringify(settings));
  }, { workspaces: opts.workspaces, activeWorkspaceId: opts.activeWorkspaceId, gitBarEnabled: opts.gitBarEnabled ?? true });
  await setupTauriMocks(page, { initialFs: opts.initialFs, openFilePath: opts.openFilePath });
  await page.exposeFunction('__gitMockHandlerBridge', opts.handler);
  await page.addInitScript((trees: Record<string, unknown>) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = (window as any).__TAURI_INTERNALS__;
    const invoke = internals.invoke.bind(internals);
    internals.invoke = (cmd: string, args: Record<string, unknown>, options: unknown) => {
      if (cmd === 'read_workspace_tree') return Promise.resolve(trees[args.root as string] ?? null);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fn = (window as any).__gitMockHandlerBridge as ((cmd: string, args: Record<string, unknown>) => unknown) | undefined;
      if (cmd.startsWith('git_') && fn) {
        return Promise.resolve(fn(cmd, args ?? {})).then((value) => {
          if (value && typeof value === 'object' && '__reject' in (value as object)) {
            return Promise.reject((value as { __reject: unknown }).__reject);
          }
          return value;
        });
      }
      return invoke(cmd, args, options);
    };
  }, opts.trees);
}

const single = {
  workspaces: [{ id: 'ws', rootPath: '/ws', name: 'ws' }],
  activeWorkspaceId: 'ws',
  trees: { '/ws': { path: '/ws', name: 'ws', kind: 'folder', children: [file('/ws/b.md')] } },
  initialFs: { '/ws/b.md': '# B\n' },
  openFilePath: '/ws/b.md',
};

test('the Git bar is off by default and no git command is invoked', async ({ page }) => {
  const calls: string[] = [];
  await withGitMock(page, {
    ...single,
    gitBarEnabled: false,
    handler: (cmd) => { calls.push(cmd); return ctx(); },
  });
  await page.goto('/');
  await expect(page.locator('.tree-row[data-tree-path="/ws/b.md"]')).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(1500);
  await expect(page.locator('.ws-git-bar')).toHaveCount(0);
  expect(calls).toEqual([]);
});

test('turning the setting on in Settings → General shows the bar', async ({ page }) => {
  const calls: string[] = [];
  await withGitMock(page, {
    ...single,
    gitBarEnabled: false,
    handler: (cmd) => { calls.push(cmd); return ctx(); },
  });
  await page.goto('/');
  await expect(page.locator('.tree-row[data-tree-path="/ws/b.md"]')).toBeVisible({ timeout: 10_000 });
  await page.locator('.settings-btn').click();
  await page.getByRole('button', { name: 'General', exact: true }).click();
  await page.getByTestId('git-bar-on').click();
  await page.locator('.settings-close-btn').click();
  await expect(page.locator('.ws-git-bar')).toBeVisible({ timeout: 5_000 });
  // enabling only reads the local status; it never syncs
  expect(calls).toEqual(['git_get_context']);
});

test('branch dropdown is populated from git_get_context, and opening the app never fetches or pulls', async ({ page }) => {
  const calls: string[] = [];
  await withGitMock(page, {
    ...single,
    handler: (cmd) => { calls.push(cmd); return ctx(); },
  });
  await page.goto('/');

  const select = page.locator('.ws-git-branch');
  await expect(select).toBeVisible({ timeout: 10_000 });
  await expect(select.locator('option')).toHaveText(['main', 'dev']);
  await expect(select).toHaveValue('dev');

  await page.waitForTimeout(1500);
  expect(calls.filter((c) => c !== 'git_get_context')).toEqual([]);
});

test('Sync runs only when clicked, and shows a translated result', async ({ page }) => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  await withGitMock(page, {
    ...single,
    handler: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'git_sync') return { state: ctx({ behind: 0 }), outcome: 'pulled' };
      return ctx({ behind: 2 });
    },
  });
  await page.goto('/');
  await expect(page.locator('.ws-git-state')).toContainText('↓2', { timeout: 10_000 });
  expect(calls.some(([c]) => c === 'git_sync')).toBe(false);

  await page.getByTestId('git-sync').click();
  await expect(page.getByTestId('git-message')).toHaveText('Updated from the remote.');
  expect(calls.filter(([c]) => c === 'git_sync')).toEqual([['git_sync', { path: '/ws', allowPull: true }]]);
});

test('Commit… lists the changed files, ticks only those saved here, commits only those, and never pushes', async ({ page }) => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  let committed = false;
  await withGitMock(page, {
    ...single,
    handler: (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'git_commit') {
        committed = true;
        return ctx({ ahead: 1 });
      }
      return committed ? ctx({ ahead: 1 }) : dirtyCtx();
    },
  });
  await page.goto('/');
  await expect(page.locator('.ws-git-state')).toContainText('Local changes', { timeout: 10_000 });

  // Save b.md from MerMark: it becomes the only pre-selected file.
  await expect(page.locator('.ProseMirror')).toContainText('B', { timeout: 10_000 });
  await page.waitForTimeout(250);
  await page.locator('.ProseMirror').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('!');
  await expect(page.locator('.tab.active .tab-unsaved')).toBeVisible({ timeout: 2_000 });
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.tab.active .tab-unsaved')).toHaveCount(0, { timeout: 5_000 });

  await page.getByTestId('git-commit').click();
  const boxes = page.locator('[data-testid="git-commit-files"] input[type="checkbox"]');
  await expect(boxes).toHaveCount(3);
  await expect(page.locator('input[data-path="b.md"]')).toBeChecked();
  await expect(page.locator('input[data-path="other.md"]')).not.toBeChecked();
  await expect(page.locator('input[data-path="new.md"]')).not.toBeChecked();

  const confirm = page.getByTestId('git-commit-confirm');
  await expect(confirm).toBeDisabled(); // no message yet
  await page.locator('#gcd-message').fill('docs: touch b');
  await expect(confirm).toBeEnabled();
  await confirm.click();

  await expect(page.getByTestId('git-message')).toHaveText('Committed locally. Use Push to publish.');
  expect(calls.filter(([c]) => c === 'git_commit')).toEqual([
    ['git_commit', { path: '/ws', message: 'docs: touch b', files: ['b.md'] }],
  ]);
  expect(calls.some(([c]) => c === 'git_push')).toBe(false);
  await expect(page.locator('.ws-git-state')).toContainText('↑1');
});

test('switching branches is refused while the editor has unsaved changes, and saving never runs git', async ({ page }) => {
  const calls: string[] = [];
  await withGitMock(page, {
    ...single,
    handler: (cmd) => { calls.push(cmd); return ctx(); },
  });
  await page.goto('/');
  await expect(page.locator('.ws-git-branch')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.ProseMirror')).toContainText('B', { timeout: 10_000 });
  await page.waitForTimeout(250);

  await page.locator('.ProseMirror').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('!');
  await expect(page.locator('.tab.active .tab-unsaved')).toBeVisible({ timeout: 2_000 });

  await page.locator('.ws-git-branch').selectOption('main');
  await expect(page.getByTestId('git-message')).toHaveText(
    'Save or discard the unsaved changes in your open files before switching branches.',
  );
  await expect(page.locator('.ws-git-branch')).toHaveValue('dev');
  expect(calls).not.toContain('git_checkout_branch');

  // After a manual save git stays quiet; only the refresh button asks again.
  await page.keyboard.press('ControlOrMeta+s');
  await expect(page.locator('.tab.active .tab-unsaved')).toHaveCount(0, { timeout: 5_000 });
  await page.waitForTimeout(1500);
  expect(calls).toEqual(['git_get_context']);
  await page.getByTestId('git-refresh').click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls).toEqual(['git_get_context', 'git_get_context']);

  // Nothing unsaved any more: the switch goes through.
  await page.locator('.ws-git-branch').selectOption('main');
  await expect.poll(() => calls.includes('git_checkout_branch')).toBe(true);
});

test('Push is a separate step: it asks first, and does nothing when cancelled', async ({ page }) => {
  const calls: string[] = [];
  await withGitMock(page, {
    ...single,
    handler: (cmd) => {
      calls.push(cmd);
      if (cmd === 'git_push') return ctx({ ahead: 0 });
      return ctx({ ahead: 2 });
    },
  });
  await page.goto('/');
  await expect(page.locator('.ws-git-state')).toContainText('↑2', { timeout: 10_000 });

  await page.getByTestId('git-push').click();
  await expect(page.getByRole('alertdialog')).toContainText('Publish 2 local commit(s)');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  expect(calls).not.toContain('git_push');

  await page.getByTestId('git-push').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Push', exact: true }).click();
  await expect(page.getByTestId('git-message')).toHaveText('Pushed.');
  expect(calls.filter((c) => c === 'git_push')).toHaveLength(1);
  await expect(page.getByTestId('git-push')).toBeDisabled(); // nothing left to push
});

test('a failing command shows a translated message instead of raw git output', async ({ page }) => {
  await withGitMock(page, {
    ...single,
    handler: (cmd) => {
      if (cmd === 'git_sync') return reject({ code: 'timeout' });
      return ctx();
    },
  });
  await page.goto('/');
  await expect(page.locator('.ws-git-bar')).toBeVisible({ timeout: 10_000 });
  await page.getByTestId('git-sync').click();
  await expect(page.getByTestId('git-message')).toHaveText('Git took too long and was stopped.');
});

test('a slow response for the previous workspace never overwrites the one the user switched to', async ({ page }) => {
  let releaseOldRepoCall: (() => void) | null = null;
  let callCount = 0;

  await withGitMock(page, {
    workspaces: [
      { id: 'ws', rootPath: '/ws', name: 'ws' },
      { id: 'ws2', rootPath: '/ws2', name: 'ws2' },
    ],
    activeWorkspaceId: 'ws',
    trees: {
      '/ws': { path: '/ws', name: 'ws', kind: 'folder', children: [file('/ws/b.md')] },
      '/ws2': { path: '/ws2', name: 'ws2', kind: 'folder', children: [file('/ws2/c.md')] },
    },
    initialFs: { '/ws/b.md': '# B\n', '/ws2/c.md': '# C\n' },
    openFilePath: '/ws/b.md',
    handler: (cmd, args) => {
      const path = args.path as string;
      if (cmd === 'git_get_context') {
        callCount++;
        if (callCount === 1) {
          return new Promise((resolve) => {
            releaseOldRepoCall = () => resolve(ctx({ repoRoot: path, currentBranch: 'old-repo-branch', branches: ['old-repo-branch'] }));
          });
        }
        return ctx({ repoRoot: path, currentBranch: 'new-repo-branch', branches: ['new-repo-branch'] });
      }
      return null;
    },
  });
  await page.goto('/');

  await expect(page.locator('.tree-row[data-tree-path="/ws2/c.md"]')).toBeVisible({ timeout: 10_000 });
  // Let the file the app opens at startup finish first, or it would become the
  // active tab after the switch below and pull the bar back to /ws.
  await expect(page.locator('.tab-bar .tab.active')).toContainText('b.md', { timeout: 8_000 });
  await expect.poll(() => callCount, { timeout: 8_000 }).toBe(1);
  // Opening a file needs a double-click (single click only selects the row).
  await page.locator('.tree-row[data-tree-path="/ws2/c.md"]').dblclick();
  await expect(page.locator('.tab-bar .tab.active')).toContainText('c.md', { timeout: 8_000 });

  const select = page.locator('.ws-git-branch');
  await expect(select).toBeVisible({ timeout: 10_000 });
  await expect(select).toHaveValue('new-repo-branch', { timeout: 10_000 });

  expect(releaseOldRepoCall).not.toBeNull();
  releaseOldRepoCall!();
  await page.waitForTimeout(300);

  await expect(select).toHaveValue('new-repo-branch');
  await expect(select.locator('option')).not.toHaveText(['old-repo-branch']);
});

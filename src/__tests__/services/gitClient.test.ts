import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

import { gitClient, toGitError } from '../../services/gitClient';

describe('gitClient', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(null);
  });

  it('maps every call to its backend command with the expected arguments', async () => {
    await gitClient.getContext('/r');
    await gitClient.checkoutBranch('/r', 'dev');
    await gitClient.sync('/r', true);
    await gitClient.commit('/r', 'msg', ['a.md']);
    await gitClient.push('/r');
    expect(invokeMock.mock.calls).toEqual([
      ['git_get_context', { path: '/r' }],
      ['git_checkout_branch', { path: '/r', branch: 'dev' }],
      ['git_sync', { path: '/r', allowPull: true }],
      ['git_commit', { path: '/r', message: 'msg', files: ['a.md'] }],
      ['git_push', { path: '/r' }],
    ]);
  });

  it('has no combined commit-and-push call', () => {
    expect(Object.keys(gitClient)).not.toContain('commitAndPush');
  });
});

describe('toGitError', () => {
  it('keeps a structured error', () => {
    expect(toGitError({ code: 'timeout' })).toEqual({ code: 'timeout', detail: undefined });
    expect(toGitError({ code: 'git_failed', detail: 'boom' })).toEqual({ code: 'git_failed', detail: 'boom' });
  });

  it('wraps anything else as unknown', () => {
    expect(toGitError('plain text')).toEqual({ code: 'unknown', detail: 'plain text' });
    expect(toGitError(new Error('x'))).toEqual({ code: 'unknown', detail: 'x' });
    expect(toGitError(null).code).toBe('unknown');
  });
});

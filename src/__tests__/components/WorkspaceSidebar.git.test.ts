import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ setTheme: vi.fn() }),
}));

import WorkspaceSidebar from '../../components/WorkspaceSidebar.vue';
import { useWorkspace, type WorkspaceNode } from '../../composables/useWorkspace';
import { useSettings } from '../../composables/useSettings';

const file = (path: string): WorkspaceNode => ({ path, name: path.split('/').pop()!, kind: 'file' });
const folder = (path: string, children: WorkspaceNode[]): WorkspaceNode => ({
  path, name: path.split('/').pop()!, kind: 'folder', children,
});

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    repoRoot: '/one',
    currentBranch: 'dev',
    branches: ['main', 'dev'],
    trackingBranch: 'origin/dev',
    dirty: true,
    ahead: 1,
    behind: 0,
    operationInProgress: false,
    changes: [
      { path: 'a.md', origPath: null, code: 'M', absPath: '/one/a.md' },
      { path: 'b.md', origPath: null, code: 'M', absPath: '/one/b.md' },
      { path: 'new.md', origPath: null, code: '?', absPath: '/one/new.md' },
    ],
    changesTruncated: false,
    ...overrides,
  };
}

const gitCalls = () => invokeMock.mock.calls.filter((c) => String(c[0]).startsWith('git_'));
const callsOf = (cmd: string) => invokeMock.mock.calls.filter((c) => c[0] === cmd);

describe('Git bar in the workspace sidebar', () => {
  const ws = useWorkspace();
  const { settings } = useSettings();
  let wrapper: VueWrapper | null = null;
  let state = ctx();

  async function mountBar(enabled: boolean) {
    settings.value.gitBarEnabled = enabled;
    wrapper = mount(WorkspaceSidebar, { attachTo: document.body });
    await flushPromises();
  }

  beforeEach(() => {
    state = ctx();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case 'git_get_context': return state;
        case 'git_sync': return { state, outcome: 'up_to_date' };
        case 'git_commit': return { ...state, changes: [], dirty: false, ahead: 2 };
        case 'git_push': return { ...state, ahead: 0 };
        case 'git_checkout_branch': return { ...state, currentBranch: args?.branch };
        default: return undefined;
      }
    });
    settings.value.workspace.openWorkspaces = [
      { id: 'one', rootPath: '/one', name: 'one' },
      { id: 'two', rootPath: '/two', name: 'two' },
    ];
    settings.value.workspace.activeWorkspaceId = 'one';
    ws.treesById.value = {
      one: folder('/one', [file('/one/a.md'), file('/one/b.md')]),
      two: folder('/two', [file('/two/a.md')]),
    };
    ws.highlightedPath.value = null;
    ws.dirtyPaths.value = new Set();
    ws.sessionSavedPaths.value = new Set();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    document.body.innerHTML = '';
    settings.value.gitBarEnabled = false;
    vi.useRealTimers();
  });

  it('is off by default: no bar and no git command is ever invoked', async () => {
    expect(settings.value.gitBarEnabled).toBe(false);
    await mountBar(false);
    expect(wrapper!.find('[data-testid="git-bar"]').exists()).toBe(false);
    ws.notifyFileSaved('/one/a.md');
    await flushPromises();
    expect(gitCalls()).toEqual([]);
  });

  it('when enabled, reads the local status only: no sync, and no polling over ten minutes', async () => {
    await mountBar(true);
    expect(wrapper!.find('[data-testid="git-bar"]').exists()).toBe(true);
    expect(gitCalls().map((c) => c[0])).toEqual(['git_get_context']);

    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(gitCalls().map((c) => c[0])).toEqual(['git_get_context']);
  });

  it('switching workspace re-reads the status but never syncs', async () => {
    await mountBar(true);
    settings.value.workspace.activeWorkspaceId = 'two';
    await flushPromises();
    expect(callsOf('git_get_context').length).toBeGreaterThanOrEqual(2);
    expect(callsOf('git_sync')).toHaveLength(0);
    expect(callsOf('git_commit')).toHaveLength(0);
    expect(callsOf('git_push')).toHaveLength(0);
  });

  it('waits for the workspace tree before asking git (the folder must be registered first)', async () => {
    ws.treesById.value = { one: null, two: null };
    await mountBar(true);
    expect(gitCalls()).toEqual([]);
    ws.treesById.value = { one: folder('/one', [file('/one/a.md')]), two: null };
    await flushPromises();
    expect(callsOf('git_get_context')).toHaveLength(1);
  });

  it('saving a file never starts a git command, not even the local status', async () => {
    await mountBar(true);
    invokeMock.mockClear();
    vi.useFakeTimers();
    ws.notifyFileSaved('/one/a.md');
    ws.notifyFileSaved('/one/b.md');
    await nextTick();
    await vi.advanceTimersByTimeAsync(5000);
    expect(gitCalls()).toEqual([]);
  });

  it('the refresh button re-reads only the local status', async () => {
    await mountBar(true);
    invokeMock.mockClear();
    await wrapper!.get('[data-testid="git-refresh"]').trigger('click');
    await flushPromises();
    expect(gitCalls().map((c) => c[0])).toEqual(['git_get_context']);
  });

  it('switching branches is refused while open files have unsaved changes', async () => {
    await mountBar(true);
    ws.dirtyPaths.value = new Set(['/one/a.md']);
    invokeMock.mockClear();
    const select = wrapper!.get<HTMLSelectElement>('.ws-git-branch');
    await select.setValue('main');
    await flushPromises();
    expect(callsOf('git_checkout_branch')).toHaveLength(0);
    expect(wrapper!.get('[data-testid="git-message"]').text()).toBe(
      'Save or discard the unsaved changes in your open files before switching branches.',
    );
    expect(select.element.value).toBe('dev');
  });

  it('a second refusal in a row still puts the select back on the current branch', async () => {
    await mountBar(true);
    ws.dirtyPaths.value = new Set(['/one/a.md']);
    invokeMock.mockClear();
    const select = wrapper!.get<HTMLSelectElement>('.ws-git-branch');
    await select.setValue('main');
    await flushPromises();
    expect(select.element.value).toBe('dev');
    // Vue has nothing to re-render the second time (the bound value never
    // changed), so the handler itself must reset the native select.
    await select.setValue('main');
    await flushPromises();
    expect(callsOf('git_checkout_branch')).toHaveLength(0);
    expect(select.element.value).toBe('dev');
  });

  it('switching branches works once nothing is unsaved', async () => {
    await mountBar(true);
    ws.dirtyPaths.value = new Set();
    await wrapper!.get<HTMLSelectElement>('.ws-git-branch').setValue('main');
    await flushPromises();
    expect(callsOf('git_checkout_branch')).toHaveLength(1);
    expect(callsOf('git_checkout_branch')[0][1]).toEqual({ path: '/one', branch: 'main' });
  });

  it('Sync is an explicit click and passes allowPull=false while files are unsaved', async () => {
    await mountBar(true);
    await wrapper!.get('[data-testid="git-sync"]').trigger('click');
    await flushPromises();
    expect(callsOf('git_sync')[0][1]).toEqual({ path: '/one', allowPull: true });

    ws.dirtyPaths.value = new Set(['/one/a.md']);
    await wrapper!.get('[data-testid="git-sync"]').trigger('click');
    await flushPromises();
    expect(callsOf('git_sync')[1][1]).toEqual({ path: '/one', allowPull: false });
  });

  it('Commit… opens a checklist with only the files saved in this session ticked, and commits just those', async () => {
    ws.notifyFileSaved('/one/b.md');
    await mountBar(true);
    await wrapper!.get('[data-testid="git-commit"]').trigger('click');
    await flushPromises();

    const boxes = [...document.body.querySelectorAll<HTMLInputElement>('[data-testid="git-commit-files"] input[type="checkbox"]')];
    expect(boxes.map((b) => [b.dataset.path, b.checked])).toEqual([
      ['a.md', false],
      ['b.md', true],
      ['new.md', false],
    ]);
    expect(callsOf('git_commit')).toHaveLength(0);

    const input = document.body.querySelector<HTMLInputElement>('#gcd-message')!;
    input.value = 'docs: update b';
    input.dispatchEvent(new Event('input'));
    await nextTick();
    document.body.querySelector<HTMLButtonElement>('[data-testid="git-commit-confirm"]')!.click();
    await flushPromises();

    expect(callsOf('git_commit')).toHaveLength(1);
    expect(callsOf('git_commit')[0][1]).toEqual({ path: '/one', message: 'docs: update b', files: ['b.md'] });
    expect(callsOf('git_push')).toHaveLength(0);
  });

  it('the commit button needs a message and at least one ticked file', async () => {
    await mountBar(true);
    await wrapper!.get('[data-testid="git-commit"]').trigger('click');
    await flushPromises();
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="git-commit-confirm"]')!;
    expect(confirm.disabled).toBe(true); // nothing saved this session, so nothing ticked
    const box = document.body.querySelector<HTMLInputElement>('input[data-path="a.md"]')!;
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    await nextTick();
    expect(confirm.disabled).toBe(true); // still no message
  });

  it('Push asks first, warns on main, and only pushes after the confirm click', async () => {
    state = ctx({ currentBranch: 'main', trackingBranch: 'origin/main', ahead: 2 });
    await mountBar(true);
    await wrapper!.get('[data-testid="git-push"]').trigger('click');
    await flushPromises();
    expect(callsOf('git_push')).toHaveLength(0);
    const dialogText = document.body.textContent ?? '';
    expect(dialogText).toContain('"main" is a main branch');

    document.body.querySelector<HTMLButtonElement>('.wcd-btn-primary')?.click();
    await flushPromises();
    expect(callsOf('git_push')).toHaveLength(1);
  });

  it('shows a translated message, not raw git text, when a command fails', async () => {
    await mountBar(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'git_sync') throw { code: 'timeout' };
      return state;
    });
    await wrapper!.get('[data-testid="git-sync"]').trigger('click');
    await flushPromises();
    expect(wrapper!.get('[data-testid="git-message"]').text()).toBe('Git took too long and was stopped.');
  });
});

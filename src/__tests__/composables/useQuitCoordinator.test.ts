import { describe, it, expect, vi } from 'vitest';
import { createQuitCoordinator, isEditorWindowLabel, type QuitEnv, type QuitHooks } from '../../composables/useQuitCoordinator';

vi.mock('@tauri-apps/api/event', () => ({ emitTo: vi.fn() }));
vi.mock('@tauri-apps/api/window', () => ({ getAllWindows: vi.fn(), getCurrentWindow: vi.fn() }));
vi.mock('@tauri-apps/plugin-process', () => ({ exit: vi.fn() }));

/** Windows that talk through one in-memory event bus, like Tauri's per-window events. */
function desktop(labels: string[], dirty: Record<string, boolean>, answers: Record<string, boolean> = {}) {
  const listeners = new Map<string, Map<string, Array<(payload: any) => void>>>();
  const exit = vi.fn(async () => {});
  const prompts: string[] = [];
  const focused: string[] = [];
  const make = (label: string) => {
    const hooks: QuitHooks = {
      hasUnsavedChanges: () => dirty[label] ?? false,
      runQuitFlow: async () => {
        if (!dirty[label]) return true;
        prompts.push(label);
        const ok = answers[label] ?? true;
        if (ok) dirty[label] = false;
        return ok;
      },
    };
    const env: QuitEnv = {
      label,
      editorWindows: async () => labels,
      listen: async (event, handler) => {
        const byEvent = listeners.get(label) ?? new Map();
        listeners.set(label, byEvent);
        const list = byEvent.get(event) ?? [];
        byEvent.set(event, list); list.push(handler);
        return () => { list.splice(list.indexOf(handler), 1); };
      },
      emitTo: async (target, event, payload) => {
        const handlers = [...(listeners.get(target)?.get(event) ?? [])];
        queueMicrotask(() => handlers.forEach(h => h(payload)));
      },
      focus: async () => { focused.push(label); },
      exit,
    };
    return createQuitCoordinator(hooks, () => env);
  };
  const windows = Object.fromEntries(labels.map(label => [label, make(label)]));
  return { windows, exit, prompts, focused };
}

describe('quit coordinator', () => {
  it('only treats editor windows as windows to ask', () => {
    expect(isEditorWindowLabel('main')).toBe(true);
    expect(isEditorWindowLabel('window-3')).toBe(true);
    expect(isEditorWindowLabel('print-document')).toBe(false);
  });

  it('exits at once when no window has unsaved changes', async () => {
    const d = desktop(['main', 'window-2'], {});
    await Promise.all(Object.values(d.windows).map(w => w.register()));
    await d.windows.main.requestQuit();
    expect(d.prompts).toEqual([]);
    expect(d.exit).toHaveBeenCalledOnce();
  });

  it('asks the asked window, then every other window with unsaved changes, before exiting', async () => {
    const d = desktop(['main', 'window-2', 'window-3'], { main: true, 'window-3': true });
    await Promise.all(Object.values(d.windows).map(w => w.register()));
    await d.windows.main.requestQuit();
    expect(d.prompts).toEqual(['main', 'window-3']);
    expect(d.focused).toEqual(['window-3']);
    expect(d.exit).toHaveBeenCalledOnce();
  });

  it('does not exit when the user cancels in the asked window', async () => {
    const d = desktop(['main', 'window-2'], { main: true, 'window-2': true }, { main: false });
    await Promise.all(Object.values(d.windows).map(w => w.register()));
    await d.windows.main.requestQuit();
    expect(d.prompts).toEqual(['main']);
    expect(d.exit).not.toHaveBeenCalled();
  });

  it('does not exit when the user cancels in another window, and stops asking', async () => {
    const d = desktop(['main', 'window-2', 'window-3'], { 'window-2': true, 'window-3': true }, { 'window-2': false });
    await Promise.all(Object.values(d.windows).map(w => w.register()));
    await d.windows.main.requestQuit();
    expect(d.prompts).toEqual(['window-2']);
    expect(d.exit).not.toHaveBeenCalled();
    // The app is still open, so a later quit works again.
    await d.windows.main.requestQuit();
    expect(d.prompts).toEqual(['window-2', 'window-2']);
  });

  it('exits when the asked window is the only one and has nothing unsaved', async () => {
    const d = desktop(['main'], {});
    await d.windows.main.register();
    await d.windows.main.requestQuit();
    expect(d.exit).toHaveBeenCalledOnce();
  });
});

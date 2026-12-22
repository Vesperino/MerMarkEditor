import { invoke } from '@tauri-apps/api/core';
import { emitTo, type UnlistenFn } from '@tauri-apps/api/event';
import { getAllWindows, getCurrentWindow } from '@tauri-apps/api/window';
import { exit } from '@tauri-apps/plugin-process';

const QUERY = 'mermark:quit-query';
const REPLY = 'mermark:quit-reply';
const RUN = 'mermark:quit-run';
const DONE = 'mermark:quit-done';
/** How long a window gets to say whether it holds unsaved changes. */
const REPLY_TIMEOUT_MS = 1500;

interface Request { id: string; from: string }
interface Reply { id: string; label: string; dirty: boolean }
interface Done { id: string; label: string; completed: boolean }

export interface QuitEnv {
  label: string;
  editorWindows: () => Promise<string[]>;
  listen: <T>(event: string, handler: (payload: T) => void) => Promise<UnlistenFn>;
  emitTo: (label: string, event: string, payload: unknown) => Promise<void>;
  focus: () => Promise<void>;
  exit: () => Promise<void>;
}

export interface QuitHooks {
  hasUnsavedChanges: () => boolean;
  runQuitFlow: () => Promise<boolean>;
}

export const isEditorWindowLabel = (label: string) => label === 'main' || label.startsWith('window-');

function tauriEnv(): QuitEnv {
  const current = getCurrentWindow();
  return {
    label: current.label,
    editorWindows: async () => (await getAllWindows()).map(window => window.label).filter(isEditorWindowLabel),
    listen: (event, handler) => current.listen(event, e => handler(e.payload as never)),
    emitTo: (label, event, payload) => emitTo(label, event, payload),
    focus: () => invoke<void>('focus_current_window'),
    exit: () => exit(0),
  };
}

/**
 * Quitting the app on macOS (Cmd+Q) from a custom menu item, so that every window
 * with unsaved changes asks before anything is lost. The native Quit item would end
 * the process without giving any window a chance to answer.
 *
 * The window that was asked to quit runs its own prompts first, then asks each other
 * window that holds unsaved changes to run theirs, one at a time. Cancelling anywhere
 * leaves the app open; when every prompt is settled the app exits.
 */
export function createQuitCoordinator(hooks: QuitHooks, makeEnv: () => QuitEnv = tauriEnv) {
  let quitting = false;
  // Resolved on first use: outside the desktop shell there is no window to ask.
  let resolved: QuitEnv | undefined;
  const env = (): QuitEnv => resolved ??= makeEnv();
  const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  /** Every editor window answers questions about itself; this one also runs prompts on request. */
  async function register(): Promise<() => void> {
    const stops = await Promise.all([
      env().listen<Request>(QUERY, ({ id, from }) => {
        void env().emitTo(from, REPLY, { id, label: env().label, dirty: hooks.hasUnsavedChanges() } satisfies Reply).catch(console.error);
      }),
      env().listen<Request>(RUN, ({ id, from }) => {
        void (async () => {
          await env().focus().catch(console.error);
          let completed = false;
          try { completed = await hooks.runQuitFlow(); } catch (error) { console.error(error); }
          await env().emitTo(from, DONE, { id, label: env().label, completed } satisfies Done);
        })().catch(console.error);
      }),
    ]);
    return () => stops.forEach(stop => stop());
  }

  /** Windows that reported unsaved changes. A window that does not answer in time counts as clean. */
  async function windowsWithUnsavedChanges(others: string[], id: string): Promise<string[]> {
    if (others.length === 0) return [];
    const dirty: string[] = [];
    const waiting = new Set(others);
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    const stop = await env().listen<Reply>(REPLY, reply => {
      if (reply.id !== id || !waiting.delete(reply.label)) return;
      if (reply.dirty) dirty.push(reply.label);
      if (waiting.size === 0) finish();
    });
    const timer = setTimeout(finish, REPLY_TIMEOUT_MS);
    try {
      await Promise.all(others.map(label => env().emitTo(label, QUERY, { id, from: env().label } satisfies Request).catch(() => { waiting.delete(label); })));
      if (waiting.size === 0) finish();
      await settled;
    } finally {
      clearTimeout(timer);
      stop();
    }
    return dirty;
  }

  /** Runs the prompts of another window and waits for its answer. */
  async function askWindow(label: string, id: string): Promise<boolean> {
    let finish!: (completed: boolean) => void;
    const answer = new Promise<boolean>(resolve => { finish = resolve; });
    const stop = await env().listen<Done>(DONE, done => { if (done.id === id && done.label === label) finish(done.completed); });
    try {
      await env().emitTo(label, RUN, { id, from: env().label } satisfies Request);
      return await answer;
    } catch (error) {
      console.error(error);
      return false;
    } finally {
      stop();
    }
  }

  async function requestQuit(): Promise<void> {
    if (quitting) return;
    quitting = true;
    try {
      const id = newId();
      const others = (await env().editorWindows()).filter(label => label !== env().label);
      const dirty = await windowsWithUnsavedChanges(others, id);
      if (!await hooks.runQuitFlow()) return;
      for (const label of dirty) {
        if (!await askWindow(label, id)) return;
      }
      await env().exit();
    } finally {
      quitting = false;
    }
  }

  return { register, requestQuit };
}

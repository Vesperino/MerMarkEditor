import type { Page } from '@playwright/test';

/**
 * Virtual file system state passed from the test via exposeFunction.
 * We use page.exposeFunction so the browser-side script can call back into
 * Node.js to read/write the shared mock state.
 */
export interface MockFs {
  [path: string]: string;
}

/**
 * Sets up Tauri IPC mocks and a virtual file system before the page loads.
 *
 * The virtual FS is backed by a plain object in Node land so tests can
 * inspect what was written without going through the UI.
 */
export async function setupTauriMocks(
  page: Page,
  opts: {
    /** Initial file system contents */
    initialFs?: MockFs;
    binaryFiles?: Record<string, number[]>;
    /** A single file queued before the editor starts. */
    openFilePath?: string | null;
    /** A batch of files queued before the editor starts. */
    openFilePaths?: string[];
    /** App version string */
    version?: string;
    windowLabel?: string;
    /** Fixed results for other IPC commands, by command name */
    commands?: Record<string, unknown>;
    /** Pause/fail a write to exercise edits while a native save is pending. */
    beforeWrite?: (path: string, content: string) => Promise<void>;
  } = {},
): Promise<{
  /** Inspect current virtual FS state from a test */
  getFs: () => MockFs;
  /** Inspect IPC calls log from a test */
  getCalls: () => Array<{ cmd: string; args: unknown }>;
  /** Queue files and send the native file-open notification. */
  openFilesFromOs: (...paths: string[]) => Promise<void>;
  /**
   * Simulate an external file change: updates the Node-side FS and fires a
   * synthetic watcher event so the app sees the file as changed externally.
   * The file must already be watched by the app (i.e. opened in a tab).
   */
  triggerExternalChange: (filePath: string, newContent: string) => Promise<void>;
}> {
  const fs: MockFs = { ...(opts.initialFs ?? {}) };
  const calls: Array<{ cmd: string; args: unknown }> = [];

  // Expose Node-side functions so the browser script can call them
  await page.exposeFunction('__mockFsRead', (path: string): string => {
    calls.push({ cmd: 'read', args: path });
    if (!(path in fs)) throw new Error(`ENOENT: ${path}`);
    return fs[path];
  });

  await page.exposeFunction('__mockFsReadBinary', (path: string): number[] => {
    calls.push({ cmd: 'readBinary', args: path });
    const bytes = opts.binaryFiles?.[path];
    if (!bytes) throw new Error(`ENOENT: ${path}`);
    return bytes;
  });

  await page.exposeFunction('__mockFsStat', (path: string) => {
    const bytes = opts.binaryFiles?.[path];
    if (!bytes && !(path in fs)) throw new Error(`ENOENT: ${path}`);
    return {
      isFile: true, isDirectory: false, isSymlink: false,
      size: bytes ? bytes.length : new TextEncoder().encode(fs[path]).length,
      mtime: null, atime: null, birthtime: null, readonly: false, fileAttributes: null,
      dev: null, ino: null, mode: null, nlink: null, uid: null, gid: null, rdev: null, blksize: null, blocks: null,
    };
  });

  await page.exposeFunction('__mockFsWrite', async (path: string, content: string): Promise<void> => {
    calls.push({ cmd: 'write', args: { path, content } });
    await opts.beforeWrite?.(path, content);
    fs[path] = content;
  });

  await page.exposeFunction('__mockFsRename', (from: string, to: string): void => {
    calls.push({ cmd: 'rename', args: { from, to } });
    if (!(from in fs)) throw new Error(`ENOENT rename: ${from}`);
    fs[to] = fs[from];
    delete fs[from];
  });

  await page.exposeFunction('__mockFsRemove', (path: string): void => {
    calls.push({ cmd: 'remove', args: path });
    delete fs[path];
  });

  await page.exposeFunction('__mockFsExists', (path: string): boolean => {
    return path in fs;
  });

  await page.exposeFunction('__mockFsWatch', (): void => {
    // no-op — watcher registration is tracked browser-side via __watchCallbacks
  });

  await page.exposeFunction('__mockDialogSave', (path: string | null): string | null => {
    calls.push({ cmd: 'dialogSave', args: path });
    return path;
  });

  // NOTE: dialogSavePath is intentionally NOT exposed via page.exposeFunction
  // because exposeFunction creates immutable bindings that can't be overridden
  // from tests. Instead, we use a plain window variable set in addInitScript,
  // which tests can override via page.evaluate.

  const pendingOpenFiles = opts.openFilePaths ?? (opts.openFilePath ? [opts.openFilePath] : []);
  const version = opts.version ?? '0.0.0-test';
  const commands = opts.commands ?? {};

  // Inject mock __TAURI_INTERNALS__ before the app JS runs
  await page.addInitScript(
    ({ pendingOpenFiles: initialOpenFiles, version, commands, windowLabel }) => {
      let lastOpenRequestId = 0;
      const pendingOpenFiles = initialOpenFiles.map(path => ({ id: ++lastOpenRequestId, path }));
      // Keep the first-run AI popover from covering toolbar controls in tests.
      // Tests that provide their own settings before this mock keep them.
      if (!localStorage.getItem('mermark-settings')) {
        localStorage.setItem('mermark-settings', JSON.stringify({ ai: { hasSeenFirstRun: true } }));
      }

      // Helper to resolve a promise from a window-exposed async Node function
      const call = (fn: string, ...args: unknown[]): Promise<unknown> =>
        (window as Record<string, unknown>)[fn]?.(...args) as Promise<unknown>;

      // Mutable dialog save path — tests override this via page.evaluate
      // Using a plain window variable (NOT page.exposeFunction) so it can be reassigned
      (window as Record<string, unknown>).__mockDialogSavePath = null;

      // Watcher callback registry: path -> Tauri callback id
      // Filled when plugin:fs|watch is invoked (see invoke handler below).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__watchCallbacks = {} as Record<string, { id: number; index: number }>;

      // Trigger a synthetic watcher event for a path (called from test via page.evaluate).
      // The Node side must have already updated the FS content before calling this.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__triggerWatchEvent = (path: string) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const channel = (window as any).__watchCallbacks[path] as { id: number; index: number } | undefined;
        if (channel) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const cb = (window as any)[`_cb_${channel.id}`];
          if (cb) cb({ index: channel.index++, message: { type: 'modify', paths: [path], attrs: null } });
        }
      };

      const eventListeners = new Map<number, { event: string; handler: number }>();
      let nextEventId = 1;
      const emitMockEvent = (event: string, payload: unknown) => {
        for (const [id, listener] of eventListeners) {
          if (listener.event === event) (window as any)[`_cb_${listener.handler}`]?.({ event, id, payload });
        }
      };
      (window as any).__emitMockEvent = emitMockEvent;
      (window as any).__openFilesFromOs = (paths: string[]) => {
        pendingOpenFiles.push(...paths.map(path => ({ id: ++lastOpenRequestId, path })));
        emitMockEvent('open-files-available', null);
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__TAURI_INTERNALS__ = {
        metadata: {
          currentWindow: { label: windowLabel },
          windows: [{ label: windowLabel }],
        },

        transformCallback(callback: (data: unknown) => unknown, once: boolean) {
          const id = Math.random();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (window as any)[`_cb_${id}`] = once
            ? (data: unknown) => { callback(data); delete (window as any)[`_cb_${id}`]; }
            : callback;
          return id;
        },

        async invoke(cmd: string, args: Record<string, unknown> | Uint8Array = {}, options: Record<string, unknown> = {}) {
          // ── fs plugin ──────────────────────────────────────────────
          if (cmd === 'plugin:fs|read_file') {
            return call('__mockFsReadBinary', (args as Record<string, unknown>).path);
          }
          if (cmd === 'plugin:fs|stat') {
            return call('__mockFsStat', (args as Record<string, unknown>).path);
          }
          if (cmd === 'plugin:fs|read_text_file') {
            const path = (args as Record<string, unknown>).path as string;
            const content = await call('__mockFsRead', path) as string;
            // Return as array of bytes (Uint8Array.from works on iterable of numbers)
            return Array.from(new TextEncoder().encode(content));
          }
          if (cmd === 'plugin:fs|write_text_file') {
            // plugin-fs v2: body = Uint8Array, path in options.headers.path (URL-encoded)
            const headers = (options as Record<string, unknown>)?.headers as Record<string, string> | undefined;
            const path = decodeURIComponent(headers?.path ?? '');
            const content = new TextDecoder().decode(args as Uint8Array);
            return call('__mockFsWrite', path, content);
          }
          if (cmd === 'plugin:fs|rename') {
            const a = args as Record<string, unknown>;
            return call('__mockFsRename', a.oldPath ?? a.from, a.newPath ?? a.to);
          }
          if (cmd === 'plugin:fs|remove') {
            return call('__mockFsRemove', (args as Record<string, unknown>).path);
          }
          if (cmd === 'plugin:fs|exists') {
            return call('__mockFsExists', (args as Record<string, unknown>).path);
          }
          if (cmd === 'plugin:fs|watch') {
            // Capture the Tauri callback id so tests can fire synthetic events.
            // plugin-fs v2 sends the callback through a Channel in `onEvent`.
            const watchArgs = args as Record<string, unknown>;
            const cbId = (watchArgs.onEvent as { id?: number } | undefined)?.id ?? watchArgs.id as number;
            const paths = (watchArgs.paths as string[]) ?? [];
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            for (const p of paths) (window as any).__watchCallbacks[p] = { id: cbId, index: 0 };
            await call('__mockFsWatch');
            return 1;
          }
          if (cmd === 'plugin:fs|unwatch') {
            return call('__mockFsWatch');
          }

          // ── dialog plugin ──────────────────────────────────────────
          if (cmd === 'plugin:dialog|open') {
            return null; // no file selected
          }
          if (cmd === 'plugin:dialog|save') {
            // Read the mutable path variable (overridable from tests via page.evaluate)
            return call('__mockDialogSave', (window as Record<string, unknown>).__mockDialogSavePath ?? null);
          }

          // ── shell plugin ───────────────────────────────────────────
          if (cmd === 'plugin:shell|open') {
            return undefined;
          }

          // ── updater ────────────────────────────────────────────────
          if (cmd.startsWith('plugin:updater')) return null;

          // ── core app ───────────────────────────────────────────────
          if (cmd === 'plugin:app|version' || cmd === 'app_get_version') return version;

          // ── event system ──────────────────────────────────────────
          if (cmd === 'plugin:event|listen') {
            const id = nextEventId++;
            const { event, handler } = args as { event: string; handler: number };
            eventListeners.set(id, { event, handler });
            return id;
          }
          if (cmd === 'plugin:event|unlisten') {
            eventListeners.delete((args as { eventId: number }).eventId);
            return undefined;
          }
          if (cmd === 'plugin:event|emit' || cmd === 'plugin:event|emit_to') return undefined;

          // ── window commands ────────────────────────────────────────
          if (cmd === 'plugin:window|set_title' || cmd === 'plugin:core|set_title') return undefined;
          if (cmd === 'plugin:window|is_maximized') return false;
          if (cmd === 'plugin:window|maximize' || cmd === 'plugin:window|unmaximize') return undefined;
          if (cmd === 'plugin:window|close' || cmd === 'plugin:window|destroy') return undefined;
          if (cmd.startsWith('plugin:window|')) return undefined;

          // ── deep-link / process ────────────────────────────────────
          if (cmd.startsWith('plugin:deep-link') || cmd.startsWith('plugin:process')) return null;

          // ── custom Rust commands ───────────────────────────────────
          if (cmd === 'next_pending_open_file') {
            await (window as any).__holdPendingOpen; // tests may delay the native queue
            const { completedId } = args as { completedId: number | null };
            if (pendingOpenFiles[0]?.id === completedId) pendingOpenFiles.shift();
            return pendingOpenFiles[0] ?? null;
          }
          if (cmd === 'get_current_window_label') return windowLabel;
          if (cmd === 'register_open_file' || cmd === 'unregister_open_file' || cmd === 'check_file_open' || cmd === 'get_window_for_file' || cmd === 'focus_window_with_file' || cmd === 'unregister_window_files') {
            return null;
          }

          if (cmd in commands) return commands[cmd];
          if (cmd === 'save_scoped_document') return false;

          // Fallback
          console.warn(`[TauriMock] Unhandled IPC: ${cmd}`, args);
          return null;
        },

        // Minimal event system
        event: {
          listen: async () => () => {},
          emit: async () => {},
          once: async () => () => {},
        },
      };
    },
    { pendingOpenFiles, version, commands, windowLabel: opts.windowLabel ?? 'main' },
  );

  const triggerExternalChange = async (filePath: string, newContent: string): Promise<void> => {
    // 1. Update the Node-side virtual FS so subsequent readTextFile calls return new content
    fs[filePath] = newContent;
    // 2. Fire a synthetic watcher event in the browser — the app will read the updated content
    await page.evaluate((path: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__triggerWatchEvent(path);
    }, filePath);
  };

  return {
    getFs: () => ({ ...fs }),
    getCalls: () => [...calls],
    openFilesFromOs: (...paths) => page.evaluate((paths) => {
      (window as any).__openFilesFromOs(paths);
    }, paths),
    triggerExternalChange,
  };
}

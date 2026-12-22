import { onMounted, onScopeDispose, ref, watch } from 'vue';
import { isTauri } from '@tauri-apps/api/core';
import { Menu, MenuItem, CheckMenuItem, Submenu, PredefinedMenuItem } from '@tauri-apps/api/menu';
import { getCurrentWindow, getAllWindows } from '@tauri-apps/api/window';
import { emitTo, type UnlistenFn } from '@tauri-apps/api/event';
import { exit } from '@tauri-apps/plugin-process';
import type { AppCommands, AppCommand, CommandMenu } from './useAppCommands';
import { useMenuLabels } from '../i18n/menus';
import { isMacPlatform } from '../utils/platform';
import { isEditorWindowLabel } from './useQuitCoordinator';

const EVENT = 'mermark:menu-command';
const QUIT_COMMAND = 'quit-app';
const isMac = isMacPlatform();
const isLinux = !isMac && /Linux/.test(navigator.platform);
// muda has no "Plus" key; an unparsable accelerator is silently dropped.
const nativeAccelerator = (shortcut?: string) => shortcut?.replace(/\+Plus$/, '+=');
type Resource = Menu | Submenu | MenuItem | CheckMenuItem | PredefinedMenuItem;

/** Native menus belong to the focused editor window, never the print helper. */
export function useNativeMenus(commands: AppCommands, options: { quit?: () => Promise<void> } = {}) {
  const ready = ref(false);
  const labels = useMenuLabels();
  let menu: Menu | null = null;
  let resources: Resource[] = [];
  let structure = '';
  let disposed = false;
  let listening = false;
  let unlisten: UnlistenFn | undefined;
  let unfocus: UnlistenFn | undefined;
  let queue = Promise.resolve();
  const handles = new Map<string, MenuItem | CheckMenuItem>();
  const states = new Map<string, string>();
  const enabled = isTauri() && !location.pathname.includes('print');
  async function route(id: string) {
    // Resolve at invocation time: a macOS app menu can outlive its owning window.
    for (const window of await getAllWindows()) {
      if ((window.label === 'main' || window.label.startsWith('window-')) && await window.isFocused()) {
        await emitTo(window.label, EVENT, id);
        return;
      }
    }
  }
  // The native Quit item would end the process without asking about unsaved changes,
  // so the macOS app menu uses its own item that goes through the editor window instead.
  async function quitApp() {
    const windows = (await getAllWindows()).filter(window => isEditorWindowLabel(window.label));
    let target = windows[0];
    for (const window of windows) {
      if (await window.isFocused()) { target = window; break; }
    }
    if (!target) { await exit(0); return; }
    await emitTo(target.label, EVENT, QUIT_COMMAND);
  }
  function schedule(activate = false) {
    queue = queue.then(async () => {
      if (disposed || !enabled || !listening) return;
      const tree = commands.menus.value;
      const signature = JSON.stringify(tree, (key, value) => ['run', 'enabled', 'checked'].includes(key) ? undefined : value);
      if (structure !== signature) {
        const old = resources;
        const next: Resource[] = [];
        const track = <T extends Resource>(resource: T) => { next.push(resource); return resource; };
        handles.clear(); states.clear();
        async function build(item: AppCommand | CommandMenu): Promise<Resource> {
          if ('items' in item) {
            const items = await Promise.all(item.items.map(build));
            return track(await Submenu.new({ text: item.label, items: items as (MenuItem | Submenu)[] }));
          }
          // OS clipboard roles keep editing scoped to the actual focused field. GTK roles
          // need libxdo, which does not exist on Wayland, so Linux runs them in the page.
          const roles = { cut: 'Cut', copy: 'Copy', paste: 'Paste', 'select-all': 'SelectAll' } as const;
          if (item.id in roles && !isLinux) return track(await PredefinedMenuItem.new({ text: item.label, item: roles[item.id as keyof typeof roles] }));
          const opts = { id: item.id, text: item.label, enabled: item.enabled, accelerator: item.id in roles ? undefined : nativeAccelerator(item.accelerator),
            action: () => {
              states.delete(item.id);
              // Windows and Linux menus belong to one window; only the shared macOS app menu needs routing.
              void (isMac ? route(item.id) : commands.execute(item.id)).catch(console.error).finally(() => schedule());
            } };
          const handle = item.checked === undefined ? await MenuItem.new(opts) : await CheckMenuItem.new({ ...opts, checked: item.checked });
          handles.set(item.id, handle);
          return track(handle);
        }
        try {
          const treeWithPlatformMenus = tree.map(m => ({ ...m, items: [...m.items] }));
          if (isMac) {
            const edit = treeWithPlatformMenus[1];
            const settings = edit.items.find(i => 'id' in i && i.id === 'show-settings')!;
            edit.items = edit.items.filter(i => i !== settings);
            const app = track(await Submenu.new({ text: 'MerMark Editor', items: [
              await build(settings) as MenuItem,
              track(await PredefinedMenuItem.new({ item: 'Separator' })),
              track(await PredefinedMenuItem.new({ item: 'Services' })),
              track(await PredefinedMenuItem.new({ item: 'Hide' })),
              track(await PredefinedMenuItem.new({ item: 'HideOthers' })),
              track(await PredefinedMenuItem.new({ item: 'ShowAll' })),
              track(await PredefinedMenuItem.new({ item: 'Separator' })),
              track(await MenuItem.new({ id: QUIT_COMMAND, text: labels.value.quitApp, accelerator: nativeAccelerator('CmdOrCtrl+Q'), action: () => { void quitApp().catch(console.error); } })),
            ] }));
            const windowMenu = track(await Submenu.new({ text: labels.value.window, items: [
              track(await PredefinedMenuItem.new({ item: 'Minimize' })),
              track(await PredefinedMenuItem.new({ item: 'Maximize' })),
              track(await PredefinedMenuItem.new({ item: 'Fullscreen' })),
            ] }));
            menu = track(await Menu.new({ items: [app, ...await Promise.all(treeWithPlatformMenus.map(build)) as Submenu[], windowMenu] }));
            await windowMenu.setAsWindowsMenuForNSApp();
          } else {
            menu = track(await Menu.new({ items: await Promise.all(treeWithPlatformMenus.map(build)) as Submenu[] }));
          }
          if (disposed) { await Promise.all(next.map(r => r.close())); return; }
          resources = next;
          structure = signature;
          activate = true;
        } catch (error) {
          structure = '';
          handles.clear(); states.clear();
          await Promise.allSettled(next.map(r => r.close()));
          throw error;
        }
        if (!isMac) {
          const previous = await menu.setAsWindowMenu(getCurrentWindow());
          await previous?.close();
        }
        await Promise.allSettled(old.map(r => r.close()));
        ready.value = true;
      }
      if (activate && isMac && menu && await getCurrentWindow().isFocused()) {
        const previous = await menu.setAsAppMenu();
        await previous?.close();
      }
      async function sync(items: (AppCommand | CommandMenu)[]) {
        for (const item of items) {
          if ('items' in item) { await sync(item.items); continue; }
          const handle = handles.get(item.id);
          if (!handle) continue;
          const state = `${item.enabled}:${item.checked}`;
          if (states.get(item.id) === state) continue;
          await handle.setEnabled(item.enabled);
          if (handle instanceof CheckMenuItem) await handle.setChecked(item.checked ?? false);
          states.set(item.id, state);
        }
      }
      await sync(tree);
    }).catch(error => { console.error('Native menu update failed:', error); });
  }
  onMounted(async () => {
    if (!enabled) return;
    unlisten = await getCurrentWindow().listen<string>(EVENT, event => {
      if (event.payload === QUIT_COMMAND) void options.quit?.().catch(console.error);
      else void commands.execute(event.payload).catch(console.error);
    });
    if (disposed) { unlisten(); return; }
    unfocus = await getCurrentWindow().onFocusChanged(event => { if (event.payload) schedule(true); });
    if (disposed) { unfocus(); return; }
    listening = true;
    schedule(true);
  });
  watch(commands.menus, () => schedule());
  onScopeDispose(() => {
    disposed = true;
    unlisten?.(); unfocus?.();
    void queue.then(() => Promise.allSettled(resources.map(r => r.close())));
  });
  return { ready };
}

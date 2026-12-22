import { ref, type Ref } from 'vue';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { exit } from '@tauri-apps/plugin-process';
import { save } from '@tauri-apps/plugin-dialog';
import { captureMarkdownSave, type MarkdownContent, type MarkdownSaveSnapshot } from '../utils/markdown-save';
import type { Tab } from './useTabs';

export interface TabToSave {
  tab: Tab;
  index: number;
  /** Pane that holds the tab, when the window has several panes. */
  paneId?: string;
}

export interface UseCloseConfirmationOptions {
  tabs: Ref<Tab[]>;
  activeTabId: Ref<string>;
  getEditorHtml: () => string;
  getMarkdownOverride?: () => string | null;
  switchToTab: (tabId: string, preserveHasChanges?: boolean) => Promise<void>;
  syncActiveTabContent?: () => void;
  /** The shared save path (atomic write + on-disk change check). Resolves to false
   *  when the user cancelled or chose the on-disk version; rejects when the write fails. */
  saveTab: (tab: Tab, filePath: string, snapshot: MarkdownSaveSnapshot) => Promise<boolean>;
  /** Unsaved tabs of every pane of the window. Without it only `tabs` is checked. */
  getAllUnsavedTabs?: () => Array<{ paneId: string; tab: Tab }>;
  /** Content of a tab of a given pane (the live editor only for the active tab of the active pane). */
  snapshotForTab?: (paneId: string, tab: Tab) => MarkdownSaveSnapshot;
}

export interface UseCloseConfirmationReturn {
  showSaveConfirmDialog: Ref<boolean>;
  currentTabToSave: Ref<TabToSave | null>;
  tabsToSaveCount: Ref<number>;
  currentTabIndex: Ref<number>;
  setupCloseHandler: () => Promise<() => void>;
  /** True when any tab of the window has unsaved changes. */
  hasUnsavedChanges: () => boolean;
  /** Asks about every unsaved tab like a window close does, but leaves the app running.
   *  Resolves to true when none is left unsaved, to false when the user cancelled. */
  runQuitFlow: () => Promise<boolean>;
  handleSave: () => Promise<void>;
  handleDiscard: () => void;
  handleCancel: () => void;
}

export function useCloseConfirmation(options: UseCloseConfirmationOptions): UseCloseConfirmationReturn {
  const { tabs, activeTabId, getEditorHtml, getMarkdownOverride, switchToTab, syncActiveTabContent, saveTab, getAllUnsavedTabs, snapshotForTab } = options;

  const showSaveConfirmDialog = ref(false);
  const currentTabToSave = ref<TabToSave | null>(null);
  const tabsToSave = ref<TabToSave[]>([]);
  const tabsToSaveCount = ref(0);
  const currentTabIndex = ref(0);

  const collectUnsavedTabs = (): TabToSave[] => {
    if (getAllUnsavedTabs) {
      return getAllUnsavedTabs().map(({ paneId, tab }) => ({ tab, paneId, index: tabs.value.indexOf(tab) }));
    }
    const unsaved: TabToSave[] = [];
    tabs.value.forEach((tab, index) => {
      if (tab.hasChanges) {
        unsaved.push({ tab, index });
      }
    });
    return unsaved;
  };

  // Set while the app is being quit: the flow then reports back instead of exiting.
  let quitResolve: ((completed: boolean) => void) | null = null;
  const finishQuit = (completed: boolean): void => {
    const resolve = quitResolve;
    quitResolve = null;
    resolve?.(completed);
  };

  const closeWindow = async (): Promise<void> => {
    // Force exit the application
    await exit(0);
  };

  const processNextTab = (): void => {
    if (tabsToSave.value.length === 0) {
      // All tabs processed, close the window
      showSaveConfirmDialog.value = false;
      currentTabToSave.value = null;
      if (quitResolve) finishQuit(true);
      else closeWindow();
      return;
    }

    currentTabIndex.value++;
    currentTabToSave.value = tabsToSave.value.shift() || null;

    if (currentTabToSave.value) {
      // Switch to the tab so user can see what they're saving
      switchToTab(currentTabToSave.value.tab.id, true);
    }
  };

  const saveTabContent = async (tab: Tab, paneId?: string): Promise<boolean> => {
    try {
      const getContent = (): MarkdownContent => {
        const raw = tab.id === activeTabId.value ? getMarkdownOverride?.() ?? null : tab.pendingMarkdown ?? null;
        return raw !== null ? { markdown: raw }
          : { html: tab.id === activeTabId.value ? getEditorHtml() : tab.content };
      };
      const snapshot = paneId !== undefined && snapshotForTab ? snapshotForTab(paneId, tab) : captureMarkdownSave(tab, getContent());
      let filePath = tab.filePath;

      if (!filePath) {
        filePath = await save({
          filters: [{ name: 'Markdown', extensions: ['md'] }],
          defaultPath: `${tab.fileName.replace(/\.[^.]+$/, '')}.md`,
        });
      }

      if (filePath) {
        // A conflict with the file on disk is put to the user by the shared save
        // path; if they decline, nothing is written and the close prompt stays.
        if (!await saveTab(tab, filePath, snapshot)) return false;
        // Never close the window over edits made while the write was pending.
        return !tab.hasChanges;
      }

      // User cancelled save dialog
      return false;
    } catch (error) {
      console.error('Error saving file:', error);
      return false;
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!currentTabToSave.value) return;

    const saved = await saveTabContent(currentTabToSave.value.tab, currentTabToSave.value.paneId);

    if (saved) {
      processNextTab();
    }
    // If not saved (user cancelled), stay on current dialog
  };

  const handleDiscard = (): void => {
    if (!currentTabToSave.value) return;

    // Mark as not having changes (discard)
    currentTabToSave.value.tab.hasChanges = false;
    processNextTab();
  };

  const handleCancel = (): void => {
    // Cancel the entire close operation
    showSaveConfirmDialog.value = false;
    currentTabToSave.value = null;
    tabsToSave.value = [];
    finishQuit(false);
    // Don't close - user wants to keep working
  };

  const hasUnsavedChanges = (): boolean => {
    syncActiveTabContent?.();
    return collectUnsavedTabs().length > 0;
  };

  const runQuitFlow = (): Promise<boolean> => {
    syncActiveTabContent?.();
    const unsavedTabs = collectUnsavedTabs();
    if (unsavedTabs.length === 0) return Promise.resolve(true);
    finishQuit(false);
    return new Promise<boolean>((resolve) => {
      quitResolve = resolve;
      tabsToSave.value = [...unsavedTabs];
      tabsToSaveCount.value = unsavedTabs.length;
      currentTabIndex.value = 0;
      processNextTab();
      showSaveConfirmDialog.value = true;
    });
  };

  const setupCloseHandler = async (): Promise<() => void> => {
    const appWindow = getCurrentWindow();

    const unlisten = await appWindow.onCloseRequested(async (event) => {
      try {
        // Sync active tab content before checking for unsaved changes
        if (syncActiveTabContent) {
          syncActiveTabContent();
        }

        const unsavedTabs = collectUnsavedTabs();

        if (unsavedTabs.length === 0) {
          // No unsaved changes - let the window close naturally
          return;
        }

        // Prevent default close to show save confirmation
        event.preventDefault();

        tabsToSave.value = [...unsavedTabs];
        tabsToSaveCount.value = unsavedTabs.length;
        currentTabIndex.value = 0;

        processNextTab();
        showSaveConfirmDialog.value = true;
      } catch (error) {
        console.error('Error in close handler:', error);
        // On error, don't prevent - let window close
      }
    });

    return unlisten;
  };

  return {
    showSaveConfirmDialog,
    currentTabToSave,
    tabsToSaveCount,
    currentTabIndex,
    setupCloseHandler,
    hasUnsavedChanges,
    runQuitFlow,
    handleSave,
    handleDiscard,
    handleCancel,
  };
}

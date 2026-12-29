import { ref, computed, type Ref, type ComputedRef } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { open as openExternal } from '@tauri-apps/plugin-shell';
import { markdownToHtml, generateSlug } from '../utils/markdown-converter';
import { captureMarkdownSave, matchesMarkdownSave, type MarkdownContent, type MarkdownSaveSnapshot } from '../utils/markdown-save';
import { isImageFile, toForwardSlashes } from '../utils/image-file-utils';
import { resolveImageLink } from '../utils/image-resolver';
import { findAnchorElement } from '../utils/anchor-target';
import { rememberHiddenDocument, usesScopedSave } from '../utils/hidden-documents';
import { aiCommands } from '../services/aiCommands';
import type { Tab, TabImage } from './useTabs';
import { EMPTY_TAB_CONTENT, DEFAULT_FILE_NAME, DOM_SELECTORS, LARGE_FILE_CHAR_THRESHOLD } from '../constants';
import { atomicWriteText } from '../utils/atomic-write';

export interface UseFileOperationsOptions {
  tabs: Ref<Tab[]>;
  activeTabId: Ref<string>;
  activeTab: ComputedRef<Tab>;
  findTabByFilePath: (filePath: string) => Tab | undefined;
  findTabByImageSource: (src: string, localFile: boolean) => Tab | undefined;
  createNewTab: (filePath?: string | null, fileContent?: string, fileName?: string) => string;
  switchToTab: (tabId: string, preserveHasChanges?: boolean) => Promise<void>;
  getEditorHtml: () => string;
  /** Raw code/split content, serialized with the document's disk EOL convention
   *  instead of converting from HTML. */
  getMarkdownOverride?: () => string | null;
  setEditorContent: (content: string) => void;
  markSaveStart?: (filePath: string) => void;
  markSaveEnd?: (filePath: string, content: string) => void;
  onFileOpened?: (filePath: string, content: string) => void;
  onImageFileOpened?: (filePath: string) => void;
  /** Fired when a file above LARGE_FILE_CHAR_THRESHOLD was opened markdown-first
   *  (tab.pendingMarkdown set, no HTML generated) — the host must present it in
   *  code view because the visual editor has nothing to show. */
  onLargeFileOpened?: (filePath: string, markdown: string) => void;
  /** Called after a successful save / save-as so the host can register a
   *  file watcher for new paths. Safe to call repeatedly — the watcher
   *  layer ignores already-watched files. */
  onAfterSave?: (filePath: string, content: string) => void;
  /** Returns 'save' | 'cancel' | mergedMarkdownString (to save the merged version).
   *  localMarkdown is the current editor content (used to compute a local→disk diff). */
  onPreSaveConflict?: (filePath: string, diskContent: string, localMarkdown: string) => Promise<'save' | 'cancel' | string>;
  /** Called when a `#anchor` link matches no heading, so the host can tell the
   *  user instead of leaving the click looking like a no-op. */
  onAnchorNotFound?: (anchor: string) => void;
  /** Called when a save the user asked for fails, so the host can say so; the tab stays unsaved. */
  onSaveError?: (filePath: string, error: unknown) => void;
}

export interface UseFileOperationsReturn {
  currentFile: ComputedRef<string | null>;
  isLoadingFile: Ref<boolean>;
  showExternalLinkDialog: Ref<boolean>;
  pendingExternalUrl: Ref<string>;
  openFile: () => Promise<void>;
  openFileFromPath: (filePath: string) => Promise<void>;
  saveFile: () => Promise<void>;
  saveFileAs: () => Promise<void>;
  /** Saves a tab's captured content to `filePath` through the same path as Ctrl+S:
   *  on-disk change check (asks the user on a conflict), atomic write, tab state update.
   *  Resolves to false when the user cancelled or chose the on-disk version. Rejects when the write fails. */
  saveTabToPath: (tab: Tab, filePath: string, snapshot: MarkdownSaveSnapshot) => Promise<boolean>;
  /** Timer-driven save: never shows a dialog; skips the write (false) when the file changed on disk. */
  autoSaveTabToPath: (tab: Tab, filePath: string, snapshot: MarkdownSaveSnapshot) => Promise<boolean>;
  handleLinkClick: (href: string) => void;
  confirmExternalLink: () => Promise<void>;
  cancelExternalLink: () => void;
  openFileInNewTab: (relativePath: string) => Promise<void>;
}

export function useFileOperations(options: UseFileOperationsOptions): UseFileOperationsReturn {
  const {
    tabs,
    activeTabId,
    activeTab,
    findTabByFilePath,
    findTabByImageSource,
    createNewTab,
    switchToTab,
    getEditorHtml,
    getMarkdownOverride,
    setEditorContent,
    markSaveStart,
    markSaveEnd,
    onAfterSave,
    onFileOpened,
    onImageFileOpened,
    onLargeFileOpened,
    onPreSaveConflict,
    onAnchorNotFound,
    onSaveError,
  } = options;

  const currentFile = computed(() => activeTab.value?.filePath || null);
  const isLoadingFile = ref(false);

  // External link confirmation state
  const showExternalLinkDialog = ref(false);
  const pendingExternalUrl = ref('');

  // Get directory from file path
  const getDirectoryFromPath = (filePath: string): string => {
    const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
    return lastSlash > 0 ? filePath.substring(0, lastSlash) : '';
  };

  const extractFileName = (filePath: string): string =>
    filePath.split(/[/\\]/).pop() || DEFAULT_FILE_NAME;

  const isActiveTabEmpty = (): boolean =>
    !activeTab.value?.image && !activeTab.value?.filePath &&
    !activeTab.value?.hasChanges && activeTab.value?.content === EMPTY_TAB_CONTENT;

  const findActiveTabIndex = (): number =>
    tabs.value.findIndex(t => t.id === activeTabId.value);

  const imageLinkName = (image: TabImage, href: string): string => {
    if (image.localFile && image.src) return extractFileName(image.src);
    const path = image.localFile ? href.split(/[?#]/, 1)[0] : new URL(image.src).pathname;
    const name = extractFileName(path);
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  };

  const openImageInTab = async (
    image: TabImage,
    fileName: string,
    filePath: string | null,
    reuseEmptyTab = false,
  ): Promise<void> => {
    if (image.src) {
      const existingTab = findTabByImageSource(image.src, image.localFile);
      if (existingTab) {
        await switchToTab(existingTab.id);
        return;
      }
    }

    const emptyTab = reuseEmptyTab && isActiveTabEmpty() ? tabs.value[findActiveTabIndex()] : undefined;
    if (emptyTab) {
      Object.assign(emptyTab, { filePath, fileName, image });
    } else {
      const newTabId = createNewTab(filePath, EMPTY_TAB_CONTENT, fileName);
      const tab = tabs.value.find(t => t.id === newTabId);
      if (!tab) return;
      tab.image = image;
      await switchToTab(newTabId);
    }
    if (filePath) onImageFileOpened?.(filePath);
  };

  const loadFileIntoTab = async (filePath: string): Promise<void> => {
    if (isImageFile(filePath)) {
      await openImageInTab({ src: toForwardSlashes(filePath), localFile: true }, extractFileName(filePath), filePath, true);
      return;
    }

    // Check if file is already open
    const existingTab = findTabByFilePath(filePath);
    if (existingTab) {
      await switchToTab(existingTab.id);
      return;
    }

    const fileContent = await readTextFile(filePath);
    await rememberHiddenDocument(filePath);
    const isLarge = fileContent.length > LARGE_FILE_CHAR_THRESHOLD;
    const htmlContent = isLarge ? '' : markdownToHtml(fileContent);
    const fileName = extractFileName(filePath);

    const activeIdx = findActiveTabIndex();
    if (isActiveTabEmpty() && activeIdx !== -1) {
      // Reuse the tab slot, but not an untitled document's redo stack. Both
      // documents can be empty even after the user has typed and undone text.
      tabs.value[activeIdx] = {
        ...tabs.value[activeIdx],
        filePath, fileName, content: htmlContent, hasChanges: false,
        originalMarkdown: fileContent, sourceMarkdown: fileContent,
        largeFile: isLarge || undefined,
        pendingMarkdown: isLarge ? fileContent : undefined,
      };
      if (!isLarge) setEditorContent(htmlContent);
    } else {
      const newTabId = createNewTab(filePath, htmlContent, fileName);
      if (!newTabId) return;
      const newTab = tabs.value.find(t => t.id === newTabId);
      if (newTab) {
        newTab.originalMarkdown = fileContent;
        newTab.sourceMarkdown = fileContent;
        newTab.largeFile = isLarge || undefined;
        newTab.pendingMarkdown = isLarge ? fileContent : undefined;
      }
      await switchToTab(newTabId);
    }

    if (isLarge) onLargeFileOpened?.(filePath, fileContent);
    onFileOpened?.(filePath, fileContent);
  };

  const openFile = async (): Promise<void> => {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          { name: 'Markdown', extensions: ['md', 'markdown'] },
          { name: 'Wszystkie pliki', extensions: ['*'] },
        ],
      });

      if (selected) {
        await loadFileIntoTab(selected as string);
      }
    } catch (error) {
      console.error('Error opening file:', error);
    }
  };

  const openFileFromPath = async (filePath: string): Promise<void> => {
    try {
      await loadFileIntoTab(filePath);
    } catch (error) {
      console.error('Error opening file from path:', error);
    }
  };

  // Returns disk content if a conflict is detected, null otherwise.
  const checkPreSaveConflict = async (filePath: string, originalMarkdown: string | null): Promise<string | null> => {
    if (!onPreSaveConflict) return null;
    return readChangedDiskContent(filePath, originalMarkdown);
  };

  // Disk content when it differs from what the tab last loaded or saved.
  const readChangedDiskContent = async (filePath: string, originalMarkdown: string | null): Promise<string | null> => {
    if (originalMarkdown === null) return null; // never loaded or saved: nothing to compare
    try {
      const currentDiskContent = await readTextFile(filePath);
      // Normalize line endings for comparison
      const normalizedDisk = currentDiskContent.replace(/\r\n/g, '\n');
      const normalizedOriginal = originalMarkdown.replace(/\r\n/g, '\n');
      return normalizedDisk !== normalizedOriginal ? currentDiskContent : null;
    } catch {
      return null; // File might not exist yet (new file)
    }
  };

  const atomicWriteFile = async (filePath: string, content: string): Promise<void> => {
    try {
      markSaveStart?.(filePath);
      if (usesScopedSave(filePath) && await invoke<boolean>('save_scoped_document', { filePath, content })) return;
      await atomicWriteText(filePath, content);
    } finally {
      markSaveEnd?.(filePath, content);
    }
  };

  const getTabContent = (tab: Tab): MarkdownContent => {
    const raw = tab.id === activeTabId.value ? getMarkdownOverride?.() ?? null : tab.pendingMarkdown ?? null;
    return raw !== null ? { markdown: raw }
      : { html: tab.id === activeTabId.value ? getEditorHtml() : tab.content };
  };

  // `unattended` is for timer-driven saves: no dialog is ever shown. When the file
  // changed on disk the write is skipped (returns false) and the tab stays dirty,
  // so the external-change handling or the next manual save deals with it.
  const writeAndUpdateTab = async (
    filePath: string,
    tab: Tab,
    initial: MarkdownSaveSnapshot,
    unattended = false,
  ): Promise<boolean> => {
    let snapshot = initial;
    let markdown = snapshot.markdown;
    let mergedContentApplied = false;
    if (unattended) {
      if (await readChangedDiskContent(filePath, initial.originalMarkdown) !== null) return false;
    } else if (onPreSaveConflict) {
      const diskContent = await checkPreSaveConflict(filePath, initial.originalMarkdown);
      if (diskContent !== null) {
        const decision = await onPreSaveConflict(filePath, diskContent, markdown);
        if (decision === 'cancel') return false;
        if (decision !== 'save') {
          markdown = decision;
          // The handler has loaded the manual merge into this tab. Compare
          // completion against that revision, not the pre-dialog editor HTML.
          snapshot = captureMarkdownSave(tab, getTabContent(tab));
          // reloadTabContent also sets the disk baseline and clears dirty state.
          // A manual merge is still unsaved until this write succeeds.
          tab.originalMarkdown = initial.originalMarkdown;
          tab.hasChanges = true;
          mergedContentApplied = true;
        }
      }
    }

    await atomicWriteFile(filePath, markdown);
    await rememberHiddenDocument(filePath);

    // Keep the captured tab object across awaits: indices and active panes can
    // change during a dialog/write, including when tabs are pinned or closed.
    const unchanged = matchesMarkdownSave(snapshot, getTabContent(tab));
    tab.filePath = filePath;
    tab.fileName = extractFileName(filePath);
    tab.originalMarkdown = markdown;
    if (unchanged) {
      tab.hasChanges = false;
      if ('html' in snapshot.content && !mergedContentApplied) tab.content = snapshot.content.html;
      tab.sourceMarkdown = markdown;
    }
    onAfterSave?.(filePath, markdown);
    return true;
  };

  const saveTabToPath = (tab: Tab, filePath: string, snapshot: MarkdownSaveSnapshot): Promise<boolean> =>
    writeAndUpdateTab(filePath, tab, snapshot);

  const autoSaveTabToPath = (tab: Tab, filePath: string, snapshot: MarkdownSaveSnapshot): Promise<boolean> =>
    writeAndUpdateTab(filePath, tab, snapshot, true);

  const saveFile = async (): Promise<void> => {
    let target: string | null = null;
    try {
      const tab = tabs.value.find(t => t.id === activeTabId.value);
      if (!tab || tab.image || (tab.filePath && !tab.hasChanges)) return;
      const snapshot = captureMarkdownSave(tab, getTabContent(tab));
      const filePath = tab.filePath ?? await save({
        filters: [{ name: 'Markdown', extensions: ['md'] }], defaultPath: 'dokument.md',
      });
      target = filePath;
      if (filePath) await writeAndUpdateTab(filePath, tab, snapshot);
    } catch (error) {
      console.error('Error saving file:', error);
      if (target) onSaveError?.(target, error);
    }
  };

  const saveFileAs = async (): Promise<void> => {
    let target: string | null = null;
    try {
      const tab = tabs.value.find(t => t.id === activeTabId.value);
      if (!tab || tab.image) return;
      const oldPath = tab.filePath;
      const snapshot = captureMarkdownSave(tab, getTabContent(tab));
      const filePath = await save({
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        defaultPath: oldPath?.split(/[/\\]/).pop() || 'dokument.md',
      });
      target = filePath;
      if (filePath && await writeAndUpdateTab(filePath, tab, snapshot)) {
        if (oldPath && oldPath !== filePath) {
          await Promise.all([
            aiCommands.sessionMigrate(oldPath, filePath),
            aiCommands.accessMigrate(oldPath, filePath),
            aiCommands.snapshotMigrate(oldPath, filePath),
          ]).catch(() => {});
        }
      }
    } catch (error) {
      console.error('Error saving file:', error);
      if (target) onSaveError?.(target, error);
    }
  };

  const openLinkInNewTab = async (relativePath: string, image: TabImage | null): Promise<void> => {
    try {
      // Save current scroll position before navigating
      const editorContainer = document.querySelector(DOM_SELECTORS.EDITOR_CONTAINER);
      if (editorContainer && activeTab.value) {
        const tabIndex = findActiveTabIndex();
        if (tabIndex !== -1) {
          tabs.value[tabIndex].scrollTop = editorContainer.scrollTop;
        }
      }

      isLoadingFile.value = true;

      if (image) {
        const filePath = image.localFile ? image.src || null : null;
        await openImageInTab(image, imageLinkName(image, relativePath), filePath);
        return;
      }

      // Get current file's directory as base
      const baseDir = currentFile.value ? getDirectoryFromPath(currentFile.value) : '';

      // Resolve the relative path
      let fullPath = relativePath;
      if (baseDir && !relativePath.match(/^[a-zA-Z]:/)) {
        fullPath = `${baseDir}/${relativePath}`.replace(/\\/g, '/');
        const parts = fullPath.split('/');
        const normalized: string[] = [];
        for (const part of parts) {
          if (part === '..') {
            normalized.pop();
          } else if (part !== '.' && part !== '') {
            normalized.push(part);
          }
        }
        fullPath = normalized.join('/');
        if (fullPath.match(/^[a-zA-Z]\//)) {
          fullPath = fullPath.replace(/^([a-zA-Z])\//, '$1:/');
        }
      }

      // Check if file is already open
      const existingTab = findTabByFilePath(fullPath);
      if (existingTab) {
        await switchToTab(existingTab.id);
        return;
      }

      // Read the file
      const fileContent = await readTextFile(fullPath);
      const isLarge = fileContent.length > LARGE_FILE_CHAR_THRESHOLD;
      const htmlContent = isLarge ? '' : markdownToHtml(fileContent);
      const fileName = extractFileName(fullPath);

      // Create new tab and switch to it
      const newTabId = createNewTab(fullPath, htmlContent, fileName);
      const newTab = tabs.value.find(t => t.id === newTabId);
      if (newTab) {
        newTab.originalMarkdown = fileContent;
        newTab.sourceMarkdown = fileContent;
        newTab.largeFile = isLarge || undefined;
        newTab.pendingMarkdown = isLarge ? fileContent : undefined;
      }
      await switchToTab(newTabId);
      if (isLarge) onLargeFileOpened?.(fullPath, fileContent);
      onFileOpened?.(fullPath, fileContent);
    } catch (error) {
      console.error('Error opening file in new tab:', error);
    } finally {
      isLoadingFile.value = false;
    }
  };

  const openFileInNewTab = (relativePath: string): Promise<void> =>
    openLinkInNewTab(relativePath, resolveImageLink(relativePath, currentFile.value));

  /**
   * The pane the user is actually looking at. Split view puts several
   * `.editor-container` elements in the document and taking the first in DOM
   * order searched the wrong pane.
   *
   * The fallback covers code+preview, where the preview pane has no
   * `.editor-pane` ancestor. Same order as usePdfExport and App.vue's scroll helpers.
   */
  const findEditorContainer = (): Element | null =>
    document.querySelector(DOM_SELECTORS.ACTIVE_EDITOR_CONTAINER) ??
    document.querySelector(DOM_SELECTORS.EDITOR_CONTAINER);

  /**
   * Large-file mode renders the document as many small editors inside one
   * `.lazy-editor` scroller; the first `.editor-container` is only one chunk
   * and does not scroll, so anchors are searched and scrolled there instead.
   */
  const findAnchorSearchRoot = (): Element | null =>
    document.querySelector(DOM_SELECTORS.LAZY_EDITOR) ?? findEditorContainer();

  /** The element that actually scrolls: the container itself, else the nearest scrollable ancestor. */
  const findScrollParent = (start: Element): Element => {
    for (let el: Element | null = start; el; el = el.parentElement) {
      const overflowY = window.getComputedStyle(el).overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight) return el;
    }
    return start;
  };

  /** Ignore differences that only come from a slugger disagreeing about separators. */
  const looseAnchorKey = (value: string): string =>
    value.toLowerCase().replace(/-+/g, '-').replace(/^-|-$/g, '');

  /**
   * Exact id first, then a tolerant match against heading TEXT.
   *
   * The fallback matters because ids are recomputed from heading text on every
   * open while `[](#anchor)` links are stored verbatim in the file, so anchors
   * written against another renderer — or against MerMark's own older slug
   * rules — would otherwise be dead forever. It also covers headings renamed in
   * WYSIWYG, whose id stays stale until the next save.
   *
   * Two deliberate restrictions keep it from guessing:
   *
   * Heading *ids* are not compared loosely. Doing so let an unrelated heading
   * that merely happens to carry a stale double-hyphen id win on DOM order over
   * the heading the link actually names, silently scrolling to the wrong
   * section. Text is the thing the author wrote the anchor against, so text is
   * what gets matched.
   *
   * An ambiguous match resolves to nothing. If two headings both normalise to
   * the target, picking the first is a coin flip; reporting it as unresolved is
   * honest and the user sees a toast rather than a plausible wrong jump.
   */
  const findAnchorTarget = (container: Element, targetId: string): HTMLElement | null => {
    const exact = Array.from(container.querySelectorAll<HTMLElement>('[id]'))
      .find((el) => el.id === targetId);
    if (exact) return exact;

    // `<a id="x"></a>` / `<a name="x"></a>`; compared as plain strings.
    const custom = findAnchorElement(container, targetId);
    if (custom) return custom;

    const wanted = looseAnchorKey(targetId);
    if (!wanted) return null;

    const matches = Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
      .filter((heading) => looseAnchorKey(generateSlug(heading.textContent ?? '')) === wanted);

    return matches.length === 1 ? matches[0] : null;
  };

  const handleLinkClick = (href: string): void => {
    // Anchor link (internal navigation)
    if (href.startsWith('#')) {
      // decodeURIComponent throws on a lone '%' — '#100%-coverage' is a real
      // anchor, and an uncaught throw here would skip the not-found toast and
      // restore exactly the silent no-op this whole change removes.
      const raw = href.slice(1);
      let targetId = raw;
      try {
        targetId = decodeURIComponent(raw);
      } catch {
        targetId = raw;
      }
      const searchRoot = findAnchorSearchRoot();
      const targetElement = searchRoot ? findAnchorTarget(searchRoot, targetId) : null;
      if (targetElement && searchRoot) {
        const scroller = findScrollParent(searchRoot);
        const containerRect = scroller.getBoundingClientRect();
        const elementRect = targetElement.getBoundingClientRect();
        const scrollOffset = elementRect.top - containerRect.top + scroller.scrollTop - 20;
        scroller.scrollTo({ top: scrollOffset, behavior: 'smooth' });
      } else {
        // Used to return silently, which is indistinguishable from a dead app.
        onAnchorNotFound?.(targetId);
      }
      return;
    }

    const image = resolveImageLink(href, currentFile.value);
    if (image) {
      void openLinkInNewTab(href, image);
      return;
    }

    // Relative markdown link
    if (href.endsWith('.md') || href.endsWith('.markdown')) {
      void openLinkInNewTab(href, null);
    } else if (href.startsWith('http://') || href.startsWith('https://') || (href.includes('.') && !href.includes('/'))) {
      // External link
      pendingExternalUrl.value = href.startsWith('http') ? href : `https://${href}`;
      showExternalLinkDialog.value = true;
    } else {
      // Could be a relative link to any file
      void openLinkInNewTab(href, null);
    }
  };

  const confirmExternalLink = async (): Promise<void> => {
    if (pendingExternalUrl.value) {
      try {
        await openExternal(pendingExternalUrl.value);
      } catch (error) {
        console.error('Error opening external link:', error);
      }
    }
    showExternalLinkDialog.value = false;
    pendingExternalUrl.value = '';
  };

  const cancelExternalLink = (): void => {
    showExternalLinkDialog.value = false;
    pendingExternalUrl.value = '';
  };

  return {
    currentFile,
    isLoadingFile,
    showExternalLinkDialog,
    pendingExternalUrl,
    openFile,
    openFileFromPath,
    saveFile,
    saveFileAs,
    saveTabToPath,
    autoSaveTabToPath,
    handleLinkClick,
    confirmExternalLink,
    cancelExternalLink,
    openFileInNewTab,
  };
}

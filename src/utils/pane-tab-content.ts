import type { MarkdownContent } from './markdown-save';
import type { Tab } from '../composables/useTabs';

export interface LiveEditorAccess {
  getMarkdownOverride: () => string | null;
  getEditorHtml: () => string;
}

/**
 * Content of one specific tab. Only the tab that is active in the active pane is
 * read from the live editor; every other tab (inactive tab, or any tab of the
 * other pane) is read from what the tab itself holds.
 */
export function paneTabContent(tab: Tab, isLive: boolean, live: LiveEditorAccess): MarkdownContent {
  const raw = isLive ? live.getMarkdownOverride() : tab.pendingMarkdown ?? null;
  return raw !== null ? { markdown: raw } : { html: isLive ? live.getEditorHtml() : tab.content };
}

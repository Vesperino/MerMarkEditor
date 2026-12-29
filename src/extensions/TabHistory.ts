import { UndoRedo } from '@tiptap/extensions';
import { closeHistory, history, redoDepth, undoDepth } from '@tiptap/pm/history';
import { Plugin, PluginKey, Selection, type EditorState } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/core';
import type { Tab } from '../composables/useTabs';
import { normalizeVisualHtml, VISUAL_PARSE_OPTIONS } from '../utils/visual-html';

export const documentLoad = new PluginKey('documentLoad');
const base = history();
const field = base.spec.state!;

// Keep ProseMirror's commands, key bindings, grouping and depth limits. A document
// load replaces the history field atomically with the document. addToHistory:false
// alone would still map the old tab's undo steps through the replacement.
export const TabHistory = UndoRedo.extend({
  addProseMirrorPlugins() {
    return [new Plugin({
      ...base.spec,
      state: {
        ...field,
        apply(tr, value, oldState, newState) {
          const load = tr.getMeta(documentLoad);
          if (!load) return field.apply(tr, value, oldState, newState);
          return load.history ?? field.init({ doc: newState.doc }, newState);
        },
      },
    })];
  },
});

interface Snapshot {
  html: string;
  savedHtml: string | null;
  doc: EditorState['doc'];
  selection: EditorState['selection'];
  history: unknown;
}

// One editor (and schema) per pane. Keep immutable data only for edited tabs.
// Closing a tab releases its entry without a second list of open tab IDs.
export function createTabHistory() {
  const snapshots = new WeakMap<Tab, Snapshot>();

  return {
    leave(tab: Tab, state: EditorState, html: string, savedHtml: string | null) {
      if (!undoDepth(state) && !redoDepth(state)) return;
      snapshots.set(tab, {
        html, savedHtml, doc: state.doc, selection: state.selection,
        // A quick round trip must still start a new typing group.
        history: field.apply(closeHistory(state.tr), base.getState(state), state, state),
      });
    },
    load(editor: Editor, tab: Tab | undefined, html: string) {
      const snapshot = tab && snapshots.get(tab);
      if (tab) snapshots.delete(tab);
      // An inactive tab can be reloaded from disk. Its old positions are invalid.
      const restore = snapshot?.html === html ? snapshot : undefined;
      editor.chain()
        .setContent(restore?.doc ?? normalizeVisualHtml(html), { parseOptions: VISUAL_PARSE_OPTIONS })
        .setMeta('addToHistory', false)
        .setMeta(documentLoad, { history: restore?.history })
        .command(({ tr }) => {
          tr.setSelection(restore?.selection.getBookmark().resolve(tr.doc) ?? Selection.atStart(tr.doc));
          return true;
        }).run();
      return restore?.savedHtml ?? null;
    },
  };
}

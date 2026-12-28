/// <reference lib="es2022.intl" />
import { ref, type Ref } from 'vue';

export type DocumentSearchMode = 'visual' | 'code';

export interface DocumentSearchMatch {
  id: string;
  index: number;
  start: number;
  end: number;
}

export interface VisualSearchMatch extends DocumentSearchMatch {
  from: number;
  to: number;
}

export interface VisualTextMap {
  text: string;
  positions: Array<number | null>;
}

export interface DocumentSearchState {
  open: boolean;
  query: string;
  mode: DocumentSearchMode;
  matches: Array<DocumentSearchMatch | VisualSearchMatch>;
  activeIndex: number;
}

export interface UseDocumentSearchOptions {
  getMode: () => DocumentSearchMode;
  getCodeText: () => string;
  getVisualTextAndMap: () => VisualTextMap | null;
  focusCodeMatch: (match: DocumentSearchMatch) => void;
  focusVisualMatch: (match: VisualSearchMatch) => void;
  applyVisualHighlights: (matches: VisualSearchMatch[], activeIndex: number) => void;
  clearVisualHighlights: () => void;
  focusSearchInput?: () => void;
  focusEditor?: () => void;
}

export interface UseDocumentSearchReturn {
  state: Ref<DocumentSearchState>;
  open: (initialQuery?: string) => Promise<void>;
  close: () => void;
  setQuery: (query: string) => void;
  refresh: () => void;
  next: () => void;
  previous: () => void;
}

// Both editors and Replace need UTF-16 boundaries in the original document.
// One NFC syllable can span several code units there (e.g. Hangul jamo).
function originalOffsets(text: string, normalized: string): Int32Array {
  const offsets = new Int32Array(normalized.length + 1);
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text);
  let offset = 0;
  let original = 0;
  while (original < text.length) {
    // Most of a document containing a decomposed filename is already NFC.
    if (text[original] === normalized[offset]) {
      original++;
      offset++;
      offsets[offset] = original;
      continue;
    }

    const { segment, index } = segments.containing(original)!;
    // The first difference may be a combining mark inside the grapheme.
    offset -= original - index;
    const size = segment.toLocaleLowerCase().normalize('NFC').length;
    // Reordered or expanded characters have no safe internal replacement boundary.
    offsets.fill(-1, offset + 1, offset + size);
    offset += size;
    original = index + segment.length;
    offsets[offset] = original;
  }
  return offsets;
}

export function findLiteralMatches(text: string, query: string): DocumentSearchMatch[] {
  if (!query) return [];

  const lower = text.toLocaleLowerCase();
  const source = lower.normalize('NFC');
  const needle = query.toLocaleLowerCase().normalize('NFC');
  const matches: DocumentSearchMatch[] = [];
  let found = source.indexOf(needle);
  if (found < 0) return matches;

  // Reuse the lowercased text when it preserves the original positions.
  const aligned = lower.length === text.length ? lower : text;
  const offsets = source === aligned ? null : originalOffsets(aligned, source);

  while (found !== -1) {
    const next = found + needle.length;
    const start = offsets?.[found] ?? found;
    const end = offsets?.[next] ?? next;
    if (start !== -1 && end !== -1) {
      matches.push({ id: `${start}:${end}`, index: matches.length, start, end });
      found = source.indexOf(needle, next);
    } else {
      found = source.indexOf(needle, found + 1);
    }
  }

  return matches;
}

function toVisualMatches(matches: DocumentSearchMatch[], map: VisualTextMap): VisualSearchMatch[] {
  return matches.flatMap((match) => {
    const from = map.positions[match.start];
    const last = map.positions[match.end - 1];
    if (from == null || last == null) return [];
    return [{
      ...match,
      from,
      to: last + 1,
    }];
  });
}

export function useDocumentSearch(options: UseDocumentSearchOptions): UseDocumentSearchReturn {
  const state = ref<DocumentSearchState>({
    open: false,
    query: '',
    mode: options.getMode(),
    matches: [],
    activeIndex: -1,
  });

  const focusActiveMatch = () => {
    if (!state.value.open || state.value.activeIndex < 0) return;
    const match = state.value.matches[state.value.activeIndex];
    if (!match) return;

    if (state.value.mode === 'visual' && 'from' in match) {
      options.focusVisualMatch(match);
    } else {
      options.focusCodeMatch(match);
    }
  };

  const refresh = () => {
    const previousActiveId = state.value.matches[state.value.activeIndex]?.id;
    state.value.mode = options.getMode();

    if (!state.value.query) {
      state.value.matches = [];
      state.value.activeIndex = -1;
      options.clearVisualHighlights();
      return;
    }

    if (state.value.mode === 'visual') {
      const map = options.getVisualTextAndMap();
      const matches = map ? toVisualMatches(findLiteralMatches(map.text, state.value.query), map) : [];
      state.value.matches = matches;
      const previousIndex = previousActiveId
        ? matches.findIndex((match) => match.id === previousActiveId)
        : -1;
      state.value.activeIndex = matches.length === 0
        ? -1
        : previousIndex >= 0
          ? previousIndex
          : Math.min(Math.max(state.value.activeIndex, 0), matches.length - 1);
      options.applyVisualHighlights(matches, state.value.activeIndex);
      return;
    }

    options.clearVisualHighlights();
    const matches = findLiteralMatches(options.getCodeText(), state.value.query);
    state.value.matches = matches;
    const previousIndex = previousActiveId
      ? matches.findIndex((match) => match.id === previousActiveId)
      : -1;
    state.value.activeIndex = matches.length === 0
      ? -1
      : previousIndex >= 0
        ? previousIndex
        : Math.min(Math.max(state.value.activeIndex, 0), matches.length - 1);
  };

  const open = async (initialQuery?: string) => {
    state.value.open = true;
    if (initialQuery !== undefined && initialQuery.length > 0) {
      state.value.query = initialQuery;
      state.value.activeIndex = 0;
    }
    refresh();
    await Promise.resolve();
    options.focusSearchInput?.();
  };

  const close = () => {
    state.value.open = false;
    state.value.matches = [];
    state.value.activeIndex = -1;
    options.clearVisualHighlights();
    options.focusEditor?.();
  };

  const setQuery = (query: string) => {
    state.value.query = query;
    state.value.activeIndex = 0;
    refresh();
  };

  const next = () => {
    if (state.value.matches.length === 0) return;
    state.value.activeIndex = (state.value.activeIndex + 1 + state.value.matches.length) % state.value.matches.length;
    if (state.value.mode === 'visual') {
      options.applyVisualHighlights(state.value.matches as VisualSearchMatch[], state.value.activeIndex);
    }
    focusActiveMatch();
  };

  const previous = () => {
    if (state.value.matches.length === 0) return;
    state.value.activeIndex = (state.value.activeIndex - 1 + state.value.matches.length) % state.value.matches.length;
    if (state.value.mode === 'visual') {
      options.applyVisualHighlights(state.value.matches as VisualSearchMatch[], state.value.activeIndex);
    }
    focusActiveMatch();
  };

  return {
    state,
    open,
    close,
    setQuery,
    refresh,
    next,
    previous,
  };
}

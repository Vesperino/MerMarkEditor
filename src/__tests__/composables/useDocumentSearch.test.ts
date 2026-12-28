import { describe, expect, it, vi } from 'vitest';
import { useDocumentSearch, findLiteralMatches, type DocumentSearchMatch } from '../../composables/useDocumentSearch';

describe('useDocumentSearch', () => {
  it('finds literal matches case-insensitively', () => {
    const matches = findLiteralMatches('Alpha beta ALPHA', 'alpha');

    expect(matches).toEqual([
      { id: '0:5', index: 0, start: 0, end: 5 },
      { id: '11:16', index: 1, start: 11, end: 16 },
    ]);
  });

  it('returns no matches for an empty query', () => {
    expect(findLiteralMatches('Alpha', '')).toEqual([]);
  });

  it('finds composed and decomposed Hangul at their original UTF-16 offsets', () => {
    const decomposed = '서울'.normalize('NFD');
    const text = `📷${decomposed}서울!`;

    for (const query of ['서울', decomposed]) {
      expect(findLiteralMatches(text, query)).toEqual([
        { id: '2:7', index: 0, start: 2, end: 7 },
        { id: '7:9', index: 1, start: 7, end: 9 },
      ]);
    }
  });

  it('matches a split final consonant without finding a partial syllable', () => {
    const text = '가\u11a8'; // 각
    expect(findLiteralMatches(text, '각')).toMatchObject([{ start: 0, end: 2 }]);
    expect(findLiteralMatches(text, '가')).toEqual([]);
  });

  it('keeps literal, case-insensitive ranges after earlier length changes', () => {
    const text = `İ ${'한'.normalize('NFD')} Cafe\u0301 [A.]`;
    expect(findLiteralMatches(text, 'CAFÉ [a.]')).toMatchObject([
      { start: text.indexOf('C'), end: text.length },
    ]);
    expect(findLiteralMatches(text, 'cafe')).toEqual([]);
  });

  it('never returns a replacement range inside a reordered grapheme', () => {
    const text = 'x\u0315\u0300';
    expect(findLiteralMatches(text, '\u0300')).toEqual([]);
    expect(findLiteralMatches(text, text.normalize('NFC'))).toMatchObject([{ start: 0, end: 3 }]);
  });

  it('cycles forward and backward through code matches', async () => {
    const focused: DocumentSearchMatch[] = [];
    const search = useDocumentSearch({
      getMode: () => 'code',
      getCodeText: () => 'one two one two',
      getVisualTextAndMap: () => null,
      focusCodeMatch: (match) => focused.push(match),
      focusVisualMatch: vi.fn(),
      applyVisualHighlights: vi.fn(),
      clearVisualHighlights: vi.fn(),
    });

    await search.open('one');

    expect(search.state.value.matches).toHaveLength(2);
    expect(search.state.value.activeIndex).toBe(0);

    search.next();
    expect(search.state.value.activeIndex).toBe(1);
    expect(focused[focused.length - 1]?.start).toBe(8);

    search.next();
    expect(search.state.value.activeIndex).toBe(0);
    expect(focused[focused.length - 1]?.start).toBe(0);

    search.previous();
    expect(search.state.value.activeIndex).toBe(1);
    expect(focused[focused.length - 1]?.start).toBe(8);
  });

  it('applies visual highlights when visual results change', async () => {
    const applyVisualHighlights = vi.fn();
    const search = useDocumentSearch({
      getMode: () => 'visual',
      getCodeText: () => '',
      getVisualTextAndMap: () => ({
        text: 'hello world hello',
        positions: Array.from({ length: 'hello world hello'.length }, (_, index) => index + 1),
      }),
      focusCodeMatch: vi.fn(),
      focusVisualMatch: vi.fn(),
      applyVisualHighlights,
      clearVisualHighlights: vi.fn(),
    });

    await search.open('hello');

    expect(search.state.value.matches).toHaveLength(2);
    expect(applyVisualHighlights).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ from: 1, to: 6 }),
        expect.objectContaining({ from: 13, to: 18 }),
      ]),
      0
    );

    search.next();
    expect(applyVisualHighlights).toHaveBeenLastCalledWith(expect.any(Array), 1);
  });

  it('highlights the entire original Hangul range in the visual editor', async () => {
    const applyVisualHighlights = vi.fn();
    const search = useDocumentSearch({
      getMode: () => 'visual',
      getCodeText: () => '',
      getVisualTextAndMap: () => ({
        text: `x\n${'서울'.normalize('NFD')}!`,
        positions: [1, null, 4, 5, 6, 7, 8, 9],
      }),
      focusCodeMatch: vi.fn(),
      focusVisualMatch: vi.fn(),
      applyVisualHighlights,
      clearVisualHighlights: vi.fn(),
    });

    await search.open('서울');

    expect(applyVisualHighlights).toHaveBeenCalledWith([
      { id: '2:7', index: 0, start: 2, end: 7, from: 4, to: 9 },
    ], 0);
  });
});

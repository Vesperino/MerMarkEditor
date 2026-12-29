import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import SplitContainer from '../../components/SplitContainer.vue';
import { useSplitView } from '../../composables/useSplitView';
import { createDefaultSplitViewState } from '../../types/pane';

const { splitState, createTab, enableSplit, switchTab } = useSplitView();
let wrapper: VueWrapper | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  splitState.value = createDefaultSplitViewState();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('editor pane index', () => {
  it('shows each pane’s outline and removes both floating indexes when disabled', async () => {
    createTab('left', null, '<h1>Left document</h1>');
    enableSplit();
    createTab('right', null, '<h1>Right document</h1>');
    wrapper = mount(SplitContainer, { props: { showIndex: true }, attachTo: document.body });
    await nextTick();

    const left = wrapper.get('[data-pane-id="left"]');
    const right = wrapper.get('[data-pane-id="right"]');
    await left.get('.index-trigger').trigger('click');
    expect(left.get('.toc-item').attributes('title')).toBe('Left document');
    await right.get('.index-trigger').trigger('click');
    expect(right.get('.toc-item').attributes('title')).toBe('Right document');

    await wrapper.setProps({ showIndex: false });
    expect(wrapper.findAll('.editor-index')).toHaveLength(0);
    expect(wrapper.findAll('.editor-container')).toHaveLength(2);
  });

  it('resets the flyout on tab switches and hides it in headingless documents', async () => {
    const headingless = splitState.value.panes[0].activeTabId;
    const first = createTab('left', null, '<h1>First document</h1>');
    const second = createTab('left', null, '<h1>Second document</h1>');
    switchTab('left', first);
    wrapper = mount(SplitContainer, { props: { showIndex: true }, attachTo: document.body });
    await nextTick();

    const editor = wrapper.get('.editor-container').element;
    await wrapper.get('.index-trigger').trigger('click');
    expect(wrapper.get('.toc-item').attributes('title')).toBe('First document');

    switchTab('left', second);
    await nextTick();
    expect(wrapper.get('.editor-container').element).toBe(editor);
    expect(wrapper.get('.index-trigger').attributes('aria-expanded')).toBe('false');
    await wrapper.get('.index-trigger').trigger('click');
    expect(wrapper.get('.toc-item').attributes('title')).toBe('Second document');

    switchTab('left', headingless);
    await nextTick();
    expect(wrapper.find('.index-trigger').isVisible()).toBe(false);
  });
});

describe('visual tab history', () => {
  async function documents() {
    const first = createTab('left', null, '<p>Plan</p>');
    const second = createTab('left', null, '<p>Plan A</p>');
    switchTab('left', first);
    const view = mount(SplitContainer, { props: { showIndex: false }, attachTo: document.body });
    wrapper = view;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1);
    const editor = view.vm.getActiveEditor()!;
    const tab = splitState.value.panes[0].tabs.find(t => t.id === first)!;
    const show = async (id: string) => { switchTab('left', id); await nextTick(); };
    return { first, second, editor, show, tab };
  }

  it('keeps distinct stacks for identical documents and separates rapid edits across a switch', async () => {
    const { first, second, editor, show, tab } = await documents();
    editor.commands.insertContentAt(5, ' A');
    expect(tab.hasChanges).toBe(true);
    await show(second);
    expect(editor.getText()).toBe('Plan A');
    expect(editor.can().undo()).toBe(false);
    editor.commands.insertContentAt(7, '2');
    await show(first);
    expect(editor.state.selection.from).toBe(7);
    editor.commands.insertContent('1');
    editor.commands.undo();
    expect(editor.getText()).toBe('Plan A');
    expect(tab.hasChanges).toBe(true);
    editor.commands.undo();
    expect(editor.getText()).toBe('Plan');
    expect(tab.hasChanges).toBe(false);
    expect(editor.can().undo()).toBe(false);
    await show(second);
    expect(editor.getText()).toBe('Plan A2');
    editor.commands.undo();
    expect(editor.getText()).toBe('Plan A');
    await show(first);
    editor.commands.redo();
    expect(editor.getText()).toBe('Plan A');
    expect(tab.hasChanges).toBe(true);
  });

  it.each(['active', 'background'])('drops stale history on an %s file reload', async mode => {
    const { first, second, editor, show, tab } = await documents();
    editor.commands.insertContentAt(5, ' A');
    await nextTick();
    tab.hasChanges = false;
    if (mode === 'background') await show(second);
    tab.content = '<p>Updated on disk</p>';
    await show(first);
    expect(editor.getText()).toBe('Updated on disk');
    expect(editor.can().undo()).toBe(false);
    expect(editor.can().redo()).toBe(false);
    // Typing immediately after a reload is still a user edit.
    editor.commands.insertContentAt(16, '!');
    await vi.advanceTimersByTimeAsync(500);
    expect(tab.hasChanges).toBe(true);
    editor.commands.undo();
    expect(tab.hasChanges).toBe(false);
  });
});

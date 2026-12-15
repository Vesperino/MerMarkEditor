<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { useI18n } from '../i18n';
import type { GitChange } from '../services/gitClient';
import { orderedSelection } from '../utils/git-changes';

/**
 * Explicit "choose what to commit" dialog for the Git bar. The list shows
 * every changed file in the workspace; only the files in `initialSelected`
 * (the ones saved from MerMark this session) start ticked. Confirming emits
 * the ticked paths and the message. Nothing is committed or pushed here.
 */
const props = defineProps<{
  changes: GitChange[];
  truncated: boolean;
  initialSelected: Set<string>;
}>();

const emit = defineEmits<{
  (e: 'confirm', payload: { message: string; files: string[] }): void;
  (e: 'cancel'): void;
}>();

const { t } = useI18n();

const message = ref('');
const selected = ref<Set<string>>(new Set(props.initialSelected));
const inputRef = ref<HTMLInputElement | null>(null);

const selectableCount = computed(() => props.changes.filter((c) => c.code !== 'U').length);
const files = computed(() => orderedSelection(props.changes, selected.value));
const canConfirm = computed(() => files.value.length > 0 && message.value.trim().length > 0);

function toggle(path: string, checked: boolean) {
  const next = new Set(selected.value);
  if (checked) next.add(path);
  else next.delete(path);
  selected.value = next;
}

function selectAll() {
  selected.value = new Set(props.changes.filter((c) => c.code !== 'U').map((c) => c.path));
}

function selectNone() {
  selected.value = new Set();
}

function onConfirm() {
  if (!canConfirm.value) return;
  emit('confirm', { message: message.value.trim(), files: files.value });
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('cancel');
  }
}

function onBackdropClick(e: MouseEvent) {
  if (e.target === e.currentTarget) emit('cancel');
}

onMounted(async () => {
  await nextTick();
  inputRef.value?.focus();
});
</script>

<template>
  <Teleport to="body">
    <div class="gcd-backdrop" @mousedown="onBackdropClick">
      <div class="gcd-panel" role="dialog" aria-modal="true" data-testid="git-commit-dialog" @keydown="onKeydown">
        <header class="gcd-header">
          <h3 class="gcd-title">{{ t.gitCommitDialogTitle }}</h3>
        </header>

        <div class="gcd-body">
          <label class="gcd-label" for="gcd-message">{{ t.gitCommitMessageLabel }}</label>
          <input
            id="gcd-message"
            ref="inputRef"
            v-model="message"
            type="text"
            class="gcd-input"
            :placeholder="t.gitCommitMessagePlaceholder"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter.prevent="onConfirm"
          />

          <div class="gcd-files-head">
            <span class="gcd-label">{{ t.gitCommitFilesLabel }}</span>
            <span class="gcd-count">{{ t.gitCommitSelectedCount(files.length, selectableCount) }}</span>
            <button type="button" class="gcd-link" @click="selectAll">{{ t.gitCommitSelectAll }}</button>
            <button type="button" class="gcd-link" @click="selectNone">{{ t.gitCommitSelectNone }}</button>
          </div>

          <ul v-if="changes.length" class="gcd-files" data-testid="git-commit-files">
            <li v-for="c in changes" :key="c.path" class="gcd-file">
              <label class="gcd-file-label" :title="c.origPath ? `${c.origPath} → ${c.path}` : c.path">
                <input
                  type="checkbox"
                  :checked="selected.has(c.path)"
                  :disabled="c.code === 'U'"
                  :data-path="c.path"
                  @change="toggle(c.path, ($event.target as HTMLInputElement).checked)"
                />
                <span class="gcd-kind" :class="`gcd-kind-${c.code === '?' ? 'new' : c.code}`" :title="t.gitChangeKind(c.code)">{{ c.code }}</span>
                <span class="gcd-path">{{ c.path }}</span>
              </label>
            </li>
          </ul>
          <p v-else class="gcd-note">{{ t.gitCommitNoChanges }}</p>
          <p v-if="truncated" class="gcd-note">{{ t.gitCommitTruncated }}</p>
          <p class="gcd-note">{{ t.gitCommitHint }}</p>
        </div>

        <footer class="gcd-actions">
          <button class="gcd-btn gcd-btn-ghost" @click="emit('cancel')">{{ t.cancel }}</button>
          <button class="gcd-btn gcd-btn-primary" data-testid="git-commit-confirm" :disabled="!canConfirm" @click="onConfirm">
            {{ t.gitCommitConfirm }}
          </button>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.gcd-backdrop {
  position: fixed;
  inset: 0;
  z-index: 11000;
  background: var(--overlay-bg);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 10vh;
}

.gcd-panel {
  width: min(520px, 94vw);
  max-height: 80vh;
  background: var(--dialog-bg);
  border: 1px solid var(--border-primary);
  border-radius: 10px;
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.gcd-header { padding: 14px 18px 8px; }

.gcd-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.gcd-body {
  padding: 4px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-height: 0;
  overflow: hidden;
}

.gcd-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.gcd-input {
  padding: 8px 10px;
  border: 1px solid var(--border-secondary);
  border-radius: 6px;
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: 13px;
}

.gcd-input:focus {
  outline: none;
  border-color: var(--primary);
  box-shadow: 0 0 0 3px var(--focus-ring-alpha);
}

.gcd-files-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 6px;
}

.gcd-count {
  margin-right: auto;
  font-size: 11px;
  color: var(--text-muted);
}

.gcd-link {
  border: none;
  background: none;
  padding: 0;
  font-size: 12px;
  color: var(--primary);
  cursor: pointer;
}

.gcd-files {
  list-style: none;
  margin: 0;
  padding: 4px;
  overflow-y: auto;
  max-height: 34vh;
  border: 1px solid var(--border-primary);
  border-radius: 6px;
  background: var(--bg-secondary);
}

.gcd-file-label {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 4px;
  font-size: 12px;
  color: var(--text-primary);
  cursor: pointer;
}

.gcd-kind {
  flex-shrink: 0;
  width: 16px;
  text-align: center;
  font-family: var(--code-font-family, monospace);
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.gcd-kind-M { color: #d97706; }
.gcd-kind-A, .gcd-kind-new { color: #16a34a; }
.gcd-kind-D, .gcd-kind-U { color: var(--danger); }

.gcd-path {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gcd-note {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.5;
}

.gcd-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 14px;
  background: var(--dialog-actions-bg);
  border-top: 1px solid var(--border-primary);
}

.gcd-btn {
  padding: 6px 14px;
  border-radius: 6px;
  font-size: 13px;
  cursor: pointer;
  border: 1px solid transparent;
}

.gcd-btn-ghost {
  background: transparent;
  border-color: var(--border-secondary);
  color: var(--text-secondary);
}

.gcd-btn-primary {
  background: var(--primary);
  color: var(--primary-contrast, #fff);
}

.gcd-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>

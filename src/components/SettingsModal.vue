<script setup lang="ts">
import KeyboardSettingsTab from './KeyboardSettingsTab.vue';
import DocumentPreview from './DocumentPreview.vue';
import { documentPreviewSample } from './documentPreviewSample';
import { useDocumentStyle } from '../composables/useDocumentStyle';
import { DOCUMENT_STYLES, OVERRIDE_LIMITS, type DocumentStyleId, type DocumentStyleOverrides } from '../styles/document-themes';
import { onMounted, onUnmounted, ref, computed, watch } from 'vue';
import { getVersion } from '@tauri-apps/api/app';
import { open as openExternal } from '@tauri-apps/plugin-shell';
import { useI18n } from '../i18n';
import { useSettings, EDITOR_FONTS, CODE_FONTS, type EditorMargin } from '../composables/useSettings';
import { BUILTIN_MERMAID_FORMATS, CUSTOM_FORMAT_ID, type MermaidFormat } from '../utils/mermaid-formats';
import { useSystemFonts } from '../composables/useSystemFonts';
import { useLayoutConfig, type LayoutZone } from '../composables/useLayoutConfig';
import { useMenuLabels } from '../i18n/menus';
import WorkspaceConfirmDialog from './WorkspaceConfirmDialog.vue';
import { getItemDef } from '../data/toolbarItems';
import AiSettingsTab from './ai/AiSettingsTab.vue';
import { useAutoUpdate } from '../composables/useAutoUpdate';

const { t, locale, setLocale, availableLocales, localeLabels } = useI18n();
const {
  settings,
  toggleAutoSave,
  setTheme,
  setThemeVariant,
  setOutlineStyle,
  setOutlinePanelSide,
  setCodeTheme,
  setDocumentStyle,
  setDocumentStyleOverride,
  resetDocumentStyleOverrides,
  setCodeFontFamily,
  setMermaidWriteFormatId,
  setEnabledReadFormatIds,
  setCustomMermaidFormat,
  setSpellcheck,
  setGitBarEnabled,
  setLoadWebImages,
  setExpandTabs,
  setShowLineNumbers,
  setEditorMargin,
  toggleCodeWordWrap,
} = useSettings();


const activeDocumentStyle = useDocumentStyle();
const activeOverrides = computed(() => settings.value.documentStyleOverrides[settings.value.documentStyle] ?? {});
const numericOverrides = computed(() => [
  { key: 'fontSize' as const, label: t.value.baseFontSize, unit: 'px' },
  { key: 'lineHeight' as const, label: t.value.lineHeight, unit: '×' },
  { key: 'paragraphSpacing' as const, label: t.value.paragraphSpacing, unit: 'em' },
  { key: 'contentWidth' as const, label: t.value.contentWidth, unit: 'px' },
]);
function updateNumericOverride(key: keyof DocumentStyleOverrides, e: Event) {
  setDocumentStyleOverride(key, Number((e.target as HTMLInputElement).value));
}
const { allFonts, monoFonts, isLoaded: fontsLoaded } = useSystemFonts();

const {
  itemsForZone,
  moveItem,
  reorderItems,
  layoutConfig,
  applyPreset,
  isZoneAllowedForItem,
} = useLayoutConfig();

// Separate system fonts into non-mono (for editor) and mono (for code)
const editorSystemFonts = computed(() =>
  allFonts.value.filter(f => f.type !== 'monospace')
);
const codeSystemFonts = computed(() => monoFonts.value);

type SettingsTab = 'appearance' | 'editor' | 'code' | 'general' | 'layout' | 'ai' | 'updates' | 'keyboard';
const props = defineProps<{ initialTab?: SettingsTab; restoreLayout?: boolean }>();
const activeTab = ref<SettingsTab>(props.initialTab ?? 'editor');
const menuLabels = useMenuLabels();
const pendingPreset = ref<'full' | 'minimal' | null>(null);
function choosePreset(preset: 'full' | 'minimal') {
  if (layoutConfig.value.preset === 'custom') pendingPreset.value = preset;
  else applyPreset(preset);
}
function confirmPreset() {
  if (pendingPreset.value) applyPreset(pendingPreset.value);
  pendingPreset.value = null;
}
watch(() => props.initialTab, tab => { if (tab) activeTab.value = tab; });
onMounted(() => { if (props.restoreLayout) choosePreset('full'); });

const mermaidFormatOptions = computed<MermaidFormat[]>(() => {
  const custom = settings.value.customMermaidFormat;
  const customEntry: MermaidFormat = {
    id: CUSTOM_FORMAT_ID,
    open: custom?.open ?? '',
    close: custom?.close ?? '',
    label: t.value.mermaidCustomFormat,
    builtin: false,
  };
  return [...BUILTIN_MERMAID_FORMATS, customEntry];
});

// Render label = `Name open • close`. The bullet separates open from close
// without resembling any markdown fence character (the previous "/" looked
// like part of the closing delimiter).
function formatDisplayLabel(fmt: MermaidFormat): string {
  if (!fmt.open || !fmt.close) return fmt.label;
  return `${fmt.label} ${fmt.open} • ${fmt.close}`;
}

const hasCustomFormat = computed(() => !!settings.value.customMermaidFormat);

// Local buffers for the custom-format inputs so typing into one field doesn't
// nuke the other while it sits half-filled. Committed via setCustomMermaidFormat
// once both have content.
const customOpenInput = ref(settings.value.customMermaidFormat?.open ?? '');
const customCloseInput = ref(settings.value.customMermaidFormat?.close ?? '');

watch(
  () => settings.value.customMermaidFormat,
  (next) => {
    customOpenInput.value = next?.open ?? '';
    customCloseInput.value = next?.close ?? '';
  },
);

function toggleReadFormat(id: string, enabled: boolean) {
  const current = settings.value.enabledReadFormatIds;
  const next = enabled
    ? Array.from(new Set([...current, id]))
    : current.filter((x) => x !== id);
  setEnabledReadFormatIds(next);
}

function onCustomChange(field: 'open' | 'close', value: string) {
  if (field === 'open') customOpenInput.value = value;
  else customCloseInput.value = value;
  const open = customOpenInput.value.trim();
  const close = customCloseInput.value.trim();
  if (!open || !close) {
    // Both fields must have content before we install the format. Until then
    // the buffers hold whatever the user typed.
    if (settings.value.customMermaidFormat) setCustomMermaidFormat(null);
    return;
  }
  setCustomMermaidFormat({ open, close });
}

function clearCustomFormat() {
  customOpenInput.value = '';
  customCloseInput.value = '';
  setCustomMermaidFormat(null);
}

// Floating help tooltip — bypasses modal `overflow` clipping and the
// webview's flaky native `title` rendering by teleporting a positioned
// panel to <body>. Triggered by hover and keyboard focus.
const activeHelpTip = ref<{ x: number; y: number; text: string; placement: 'right' | 'left' } | null>(null);

function showHelpTip(e: Event, text: string) {
  const el = e.currentTarget as HTMLElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  // Prefer placing to the right; flip left if it would overflow the viewport.
  const estWidth = 340;
  const pad = 8;
  const placeRight = rect.right + estWidth + pad < window.innerWidth;
  activeHelpTip.value = {
    x: placeRight ? rect.right + pad : rect.left - estWidth - pad,
    y: rect.top - 4,
    text,
    placement: placeRight ? 'right' : 'left',
  };
}

function hideHelpTip() {
  activeHelpTip.value = null;
}

const {
  updateInfo,
  updateProgress,
  isUpdating,
  updateError,
  isCheckingForUpdates,
  noUpdateFound,
  updatesViaFlatpak,
  portableBuild,
  checkForUpdatesManual,
  downloadAndInstallUpdate,
} = useAutoUpdate();

// ============ Layout Tab - Drag & Drop ============
const layoutZones: { zone: LayoutZone; labelKey: 'topToolbar' | 'bottomStatusBar' | 'leftSidebar' | 'hiddenItems' }[] = [
  { zone: 'toolbar', labelKey: 'topToolbar' },
  { zone: 'statusbar', labelKey: 'bottomStatusBar' },
  { zone: 'leftbar', labelKey: 'leftSidebar' },
  { zone: 'hidden', labelKey: 'hiddenItems' },
];

const toolbarZoneItems = itemsForZone('toolbar');
const statusbarZoneItems = itemsForZone('statusbar');
const leftbarZoneItems = itemsForZone('leftbar');
const hiddenZoneItems = itemsForZone('hidden');

const zoneItemsMap = computed(() => ({
  toolbar: toolbarZoneItems.value,
  statusbar: statusbarZoneItems.value,
  leftbar: leftbarZoneItems.value,
  hidden: hiddenZoneItems.value,
}));

const showHidden = ref(false);

// Zone labels for move-to buttons
const zoneLabelMap: Record<LayoutZone, 'topToolbar' | 'bottomStatusBar' | 'leftSidebar' | 'hiddenItems'> = {
  toolbar: 'topToolbar',
  statusbar: 'bottomStatusBar',
  leftbar: 'leftSidebar',
  hidden: 'hiddenItems',
};
const allZoneKeys: LayoutZone[] = ['toolbar', 'statusbar', 'leftbar', 'hidden'];

function getOtherZones(currentZone: LayoutZone): LayoutZone[] {
  return allZoneKeys.filter(z => z !== currentZone);
}

/** True when the candidate zone accepts this item (drag/drop + move buttons). */
function canPlaceItemIn(itemId: string, zone: LayoutZone): boolean {
  return isZoneAllowedForItem(itemId, zone);
}

function moveItemTo(itemId: string, targetZone: LayoutZone) {
  moveItem(itemId, targetZone);
}

function getItemLabel(id: string): string {
  const def = getItemDef(id);
  if (!def) return id;
  // Use the labelKey to get translated label
  const key = def.labelKey as keyof typeof t.value;
  const val = t.value[key];
  return typeof val === 'string' ? val : id;
}

// Pointer-based drag & drop (document-level listeners for reliable tracking)
const dragItemId = ref<string | null>(null);
const dragSourceZone = ref<LayoutZone | null>(null);
const dropTargetZone = ref<LayoutZone | null>(null);
const dropInsertIndex = ref<number | null>(null);
const isDragging = ref(false);

let ghostEl: HTMLElement | null = null;
let ghostOffsetX = 0;
let ghostOffsetY = 0;
let indicatorEl: HTMLElement | null = null;

// Zone element refs for hit-testing
const zoneRefs = ref<Record<string, HTMLElement | null>>({});

function setZoneRef(zone: LayoutZone, el: HTMLElement | null) {
  zoneRefs.value[zone] = el;
}

function createIndicator() {
  if (indicatorEl) return;
  indicatorEl = document.createElement('div');
  indicatorEl.className = 'layout-drop-indicator';
  indicatorEl.style.cssText = 'position:fixed;height:2px;background:var(--primary,#3b82f6);border-radius:1px;z-index:100000;pointer-events:none;display:none;';
}

function showIndicator(x: number, y: number, width: number) {
  if (!indicatorEl) createIndicator();
  indicatorEl!.style.left = `${x}px`;
  indicatorEl!.style.top = `${y - 1}px`;
  indicatorEl!.style.width = `${width}px`;
  indicatorEl!.style.display = 'block';
  if (!indicatorEl!.parentElement) document.body.appendChild(indicatorEl!);
}

function hideIndicator() {
  if (indicatorEl) indicatorEl.style.display = 'none';
}

function onPointerDown(e: PointerEvent, itemId: string, sourceZone: LayoutZone) {
  if (e.button !== 0) return;
  e.preventDefault();

  dragItemId.value = itemId;
  dragSourceZone.value = sourceZone;

  const target = e.currentTarget as HTMLElement;
  const rect = target.getBoundingClientRect();
  ghostOffsetX = e.clientX - rect.left;
  ghostOffsetY = e.clientY - rect.top;

  // Create ghost
  const ghost = target.cloneNode(true) as HTMLElement;
  ghost.classList.add('layout-ghost');
  ghost.style.width = `${rect.width}px`;
  ghost.style.left = `${e.clientX - ghostOffsetX}px`;
  ghost.style.top = `${e.clientY - ghostOffsetY}px`;
  document.body.appendChild(ghost);
  ghostEl = ghost;
  isDragging.value = true;

  createIndicator();

  // Use document-level listeners (no pointer capture)
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
}

function onPointerMove(ev: PointerEvent) {
  if (!isDragging.value) return;

  // Move ghost
  if (ghostEl) {
    ghostEl.style.left = `${ev.clientX - ghostOffsetX}px`;
    ghostEl.style.top = `${ev.clientY - ghostOffsetY}px`;
  }

  // Hit-test zones — but reject zones that disallow this item so the user
  // doesn't see a fake drop indicator over a forbidden target.
  const rawHit = getZoneAtPoint(ev.clientX, ev.clientY);
  const hitZone = rawHit && dragItemId.value && !canPlaceItemIn(dragItemId.value, rawHit)
    ? null
    : rawHit;
  dropTargetZone.value = hitZone;

  // Show drop indicator
  if (hitZone) {
    const zoneEl = zoneRefs.value[hitZone];
    if (zoneEl) {
      const items = Array.from(zoneEl.querySelectorAll('.layout-item:not(.dragging)')) as HTMLElement[];
      const { index, y, width, x } = getDropPosition(items, zoneEl, ev.clientY);
      dropInsertIndex.value = index;
      showIndicator(x, y, width);
    }
  } else {
    dropInsertIndex.value = null;
    hideIndicator();
  }
}

function onPointerUp(ev: PointerEvent) {
  document.removeEventListener('pointermove', onPointerMove);
  document.removeEventListener('pointerup', onPointerUp);

  if (isDragging.value && dragItemId.value && dragSourceZone.value) {
    const rawTarget = getZoneAtPoint(ev.clientX, ev.clientY);
    const targetZone = rawTarget && !canPlaceItemIn(dragItemId.value, rawTarget)
      ? null
      : rawTarget;

    if (targetZone) {
      const zoneEl = zoneRefs.value[targetZone];
      const allItems = Array.from(zoneEl?.querySelectorAll('.layout-item') ?? []) as HTMLElement[];
      const { index: rawDropIndex } = getDropPosition(allItems, zoneEl!, ev.clientY);

      if (targetZone !== dragSourceZone.value) {
        // Move to different zone at specific position
        const targetIds = zoneItemsMap.value[targetZone].map(i => i.id);
        const newIds = [...targetIds];
        newIds.splice(rawDropIndex, 0, dragItemId.value);
        reorderItems(targetZone, newIds);
      } else {
        // Reorder within same zone
        const currentIds = zoneItemsMap.value[targetZone].map(i => i.id);
        const fromIndex = currentIds.indexOf(dragItemId.value);
        if (fromIndex !== -1 && rawDropIndex !== fromIndex) {
          const reordered = [...currentIds];
          reordered.splice(fromIndex, 1);
          const insertAt = rawDropIndex > fromIndex ? rawDropIndex - 1 : rawDropIndex;
          reordered.splice(insertAt, 0, dragItemId.value);
          reorderItems(targetZone, reordered);
        }
      }
    }
  }

  // Cleanup
  if (ghostEl) { ghostEl.remove(); ghostEl = null; }
  hideIndicator();
  isDragging.value = false;
  dragItemId.value = null;
  dragSourceZone.value = null;
  dropTargetZone.value = null;
  dropInsertIndex.value = null;
}

function getZoneAtPoint(x: number, y: number): LayoutZone | null {
  for (const [zone, el] of Object.entries(zoneRefs.value)) {
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return zone as LayoutZone;
    }
  }
  return null;
}

function getDropPosition(items: HTMLElement[], zoneEl: HTMLElement, clientY: number): { index: number; y: number; width: number; x: number } {
  const zoneRect = zoneEl.getBoundingClientRect();

  if (items.length === 0) {
    return { index: 0, y: zoneRect.top + zoneRect.height / 2, width: zoneRect.width - 12, x: zoneRect.left + 6 };
  }

  for (let i = 0; i < items.length; i++) {
    const rect = items[i].getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    if (clientY < midY) {
      return { index: i, y: rect.top, width: zoneRect.width - 12, x: zoneRect.left + 6 };
    }
  }

  const lastRect = items[items.length - 1].getBoundingClientRect();
  return { index: items.length, y: lastRect.bottom + 2, width: zoneRect.width - 12, x: zoneRect.left + 6 };
}

const emit = defineEmits<{
  close: [];
  showWhatsNew: [];
}>();

const appVersion = ref('');
const panelRef = ref<HTMLElement | null>(null);

const handleKeydown = (e: KeyboardEvent) => {
  if (e.defaultPrevented) return;
  if (e.key === 'Escape') {
    emit('close');
  }
};

onMounted(async () => {
  window.addEventListener('keydown', handleKeydown);
  // Opened from a shortcut, focus would stay in the document behind the dialog.
  panelRef.value?.focus({ preventScroll: true });
  try {
    appVersion.value = await getVersion();
  } catch {
    appVersion.value = '?';
  }
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
});
</script>

<template>
  <div class="settings-overlay" @click.self="emit('close')">
    <div ref="panelRef" class="settings-panel" tabindex="-1">
      <div class="settings-header">
        <h3>{{ t.settings }}</h3>
        <button @click="emit('close')" class="settings-close-btn" :title="t.close">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="18" y1="6" x2="6" y2="18"/>
            <line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>

      <div class="settings-body">
        <!-- Tab Navigation -->
        <div class="settings-tabs">
          <button
            v-for="tab in (['appearance', 'editor', 'code', 'general', 'layout', 'keyboard', 'ai', 'updates'] as SettingsTab[])"
            :key="tab"
            class="settings-tab"
            :class="{ active: activeTab === tab }"
            @click="activeTab = tab"
          >
            <!-- Appearance icon -->
            <svg v-if="tab === 'appearance'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="5"/>
              <line x1="12" y1="1" x2="12" y2="3"/>
              <line x1="12" y1="21" x2="12" y2="23"/>
              <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/>
              <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
              <line x1="1" y1="12" x2="3" y2="12"/>
              <line x1="21" y1="12" x2="23" y2="12"/>
              <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/>
              <line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
            </svg>
            <!-- Editor icon -->
            <svg v-else-if="tab === 'editor'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
            </svg>
            <!-- Code icon -->
            <svg v-else-if="tab === 'code'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="16,18 22,12 16,6"/>
              <polyline points="8,6 2,12 8,18"/>
            </svg>
            <!-- General icon -->
            <svg v-else-if="tab === 'general'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="3"/>
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
            </svg>
            <!-- Layout icon -->
            <svg v-else-if="tab === 'layout'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2"/>
              <line x1="3" y1="9" x2="21" y2="9"/>
              <line x1="9" y1="9" x2="9" y2="21"/>
            </svg>
            <svg v-else-if="tab === 'keyboard'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h2m2 0h2m2 0h2m2 0h1M6 13h2m2 0h2m2 0h2M7 16h10"/></svg>
            <!-- AI icon -->
            <svg v-else-if="tab === 'ai'" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
            </svg>
            <!-- Updates icon -->
            <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/>
              <polyline points="17 6 23 6 23 12"/>
            </svg>
            {{ tab === 'appearance' ? t.appearance : tab === 'editor' ? t.editor : tab === 'code' ? t.code : tab === 'general' ? t.general : tab === 'layout' ? t.layout : tab === 'keyboard' ? t.keyboardShortcuts : tab === 'ai' ? t.aiTabLabel : t.updatesTab }}
          </button>
        </div>

        <!-- Tab Content -->
        <div class="settings-content">

          <KeyboardSettingsTab v-if="activeTab === 'keyboard'" />

          <!-- Appearance Tab -->
          <div v-if="activeTab === 'appearance'" class="settings-section">
            <div class="setting-row">
              <label class="setting-label">{{ t.darkMode }} / {{ t.lightMode }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: settings.theme === 'light' }"
                    @click="setTheme('light')"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <circle cx="12" cy="12" r="5"/>
                      <line x1="12" y1="1" x2="12" y2="3"/>
                      <line x1="12" y1="21" x2="12" y2="23"/>
                      <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/>
                      <line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
                      <line x1="1" y1="12" x2="3" y2="12"/>
                      <line x1="21" y1="12" x2="23" y2="12"/>
                    </svg>
                    {{ t.lightMode }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.theme === 'dark' }"
                    @click="setTheme('dark')"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
                    </svg>
                    {{ t.darkMode }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.language }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    v-for="loc in availableLocales"
                    :key="loc"
                    class="toggle-option"
                    :class="{ active: locale === loc }"
                    @click="locale !== loc && setLocale(loc)"
                  >
                    {{ localeLabels[loc] }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.expandTabs }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.expandTabs }"
                    @click="setExpandTabs(false)"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.expandTabs }"
                    @click="setExpandTabs(true)"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <span id="document-outline-label" class="setting-label">{{ t.documentOutline }}</span>
              <div class="setting-control">
                <div class="toggle-group" role="group" aria-labelledby="document-outline-label">
                  <button
                    type="button"
                    class="toggle-option"
                    :class="{ active: settings.outlineStyle === 'hover' }"
                    :aria-pressed="settings.outlineStyle === 'hover'"
                    :title="t.outlineStyleHoverHint"
                    @click="setOutlineStyle('hover')"
                  >
                    {{ t.outlineStyleHover }}
                  </button>
                  <button
                    type="button"
                    class="toggle-option"
                    :class="{ active: settings.outlineStyle === 'panel' }"
                    :aria-pressed="settings.outlineStyle === 'panel'"
                    :title="t.outlineStylePanelHint"
                    @click="setOutlineStyle('panel')"
                  >
                    {{ t.outlineStylePanel }}
                  </button>
                </div>
              </div>
            </div>

            <div v-if="settings.outlineStyle === 'panel'" class="setting-row">
              <span id="outline-panel-side-label" class="setting-label">{{ t.outlinePanelSide }}</span>
              <div class="setting-control">
                <div class="toggle-group" role="group" aria-labelledby="outline-panel-side-label">
                  <button
                    type="button"
                    class="toggle-option"
                    :class="{ active: settings.outlinePanelSide === 'left' }"
                    :aria-pressed="settings.outlinePanelSide === 'left'"
                    @click="setOutlinePanelSide('left')"
                  >
                    {{ t.outlinePanelSideLeft }}
                  </button>
                  <button
                    type="button"
                    class="toggle-option"
                    :class="{ active: settings.outlinePanelSide === 'right' }"
                    :aria-pressed="settings.outlinePanelSide === 'right'"
                    @click="setOutlinePanelSide('right')"
                  >
                    {{ t.outlinePanelSideRight }}
                  </button>
                </div>
              </div>
            </div>

            <!-- Application chrome only; document rendering belongs to Editor. -->
            <div class="setting-row">
              <label class="setting-label">{{ t.themeVariantLabel }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: settings.themeVariant === 'default' }"
                    @click="setThemeVariant('default')"
                  >
                    {{ t.themeVariantDefault }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.themeVariant === 'minimal' }"
                    @click="setThemeVariant('minimal')"
                  >
                    {{ t.themeVariantMinimal }}
                  </button>
                </div>
              </div>
            </div>

            <p class="setting-help">{{ t.themeVariantHint }}</p>

            <!-- Workspace controls live exclusively in the left sidebar
                 now — no need to duplicate them under Settings. -->
          </div>

          <!-- Editor Tab -->
          <div v-if="activeTab === 'editor'" class="settings-section">
            <div class="setting-row">
              <label class="setting-label" for="document-style">{{ t.documentStyle }}</label>
              <select id="document-style" class="setting-select" data-testid="document-style-select" :value="settings.documentStyle" @change="e => setDocumentStyle((e.target as HTMLSelectElement).value as DocumentStyleId)">
                <option v-for="style in DOCUMENT_STYLES" :key="style.id" :value="style.id">{{ style.label }}</option>
              </select>
            </div>
            <details class="document-overrides" data-testid="document-overrides">
              <summary>{{ t.styleOverrides }}</summary>
              <p class="setting-hint">{{ t.styleOverridesHint }}</p>
              <div class="setting-row">
                <label class="setting-label" for="document-font">{{ t.editorFont }}</label>
                <div class="setting-control override-control">
                  <select id="document-font" class="setting-select" data-testid="override-fontFamily" :value="activeOverrides.fontFamily ?? ''" @change="e => setDocumentStyleOverride('fontFamily', (e.target as HTMLSelectElement).value || undefined)">
                    <option value="">{{ t.styleDefault }}</option>
                    <optgroup label="Presets"><option v-for="font in EDITOR_FONTS" :key="font.id" :value="font.id">{{ font.label }}</option></optgroup>
                    <optgroup v-if="fontsLoaded && editorSystemFonts.length" :label="t.systemFonts"><option v-for="font in editorSystemFonts" :key="font.family" :value="font.family">{{ font.family }}</option></optgroup>
                  </select>
                  <button class="override-reset" :disabled="!activeOverrides.fontFamily" @click="setDocumentStyleOverride('fontFamily', undefined)">{{ t.resetStyleValue }}</button>
                </div>
              </div>
              <div v-for="control in numericOverrides" :key="control.key" class="setting-row">
                <label class="setting-label" :for="'override-' + control.key">{{ control.label }} <small v-if="activeOverrides[control.key] === undefined">{{ t.styleDefault }}</small></label>
                <div class="setting-control override-control">
                  <input :id="'override-' + control.key" :data-testid="'override-' + control.key" class="setting-range" type="range" :min="OVERRIDE_LIMITS[control.key][0]" :max="OVERRIDE_LIMITS[control.key][1]" :step="OVERRIDE_LIMITS[control.key][2]" :value="activeDocumentStyle[control.key]" @input="e => updateNumericOverride(control.key, e)" />
                  <output class="range-value">{{ Number(activeDocumentStyle[control.key].toFixed(2)) }}{{ control.unit }}</output>
                  <button class="override-reset" :disabled="activeOverrides[control.key] === undefined" @click="setDocumentStyleOverride(control.key, undefined)">{{ t.resetStyleValue }}</button>
                </div>
              </div>
              <button class="override-reset reset-all" @click="resetDocumentStyleOverrides">{{ t.resetStyleOverrides }}</button>
            </details>
            <div class="setting-row">
              <label class="setting-label" for="editor-margin">{{ t.editorMargin }}</label>
              <select id="editor-margin" class="setting-select" data-testid="editor-margin-select" :value="settings.editorMargin" @change="e => setEditorMargin((e.target as HTMLSelectElement).value as EditorMargin)">
                <option value="pageless">{{ t.editorMarginPageless }}</option>
                <option value="small">{{ t.editorMarginSmall }}</option>
                <option value="medium">{{ t.editorMarginMedium }}</option>
                <option value="large">{{ t.editorMarginLarge }}</option>
              </select>
            </div>
            <div class="style-preview-frame"><DocumentPreview :source="documentPreviewSample" :document-style="activeDocumentStyle" /></div>

            <div class="setting-row">
              <label class="setting-label">{{ t.spellcheck }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.spellcheck }"
                    @click="setSpellcheck(false)"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.spellcheck }"
                    @click="setSpellcheck(true)"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.showLineNumbers }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.showLineNumbers }"
                    @click="setShowLineNumbers(false)"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.showLineNumbers }"
                    @click="setShowLineNumbers(true)"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>

          </div>

          <!-- Code Tab -->
          <div v-if="activeTab === 'code'" class="settings-section">
            <div class="setting-row">
              <label class="setting-label">{{ t.codeTheme }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: settings.codeTheme === 'dark' }"
                    @click="setCodeTheme('dark')"
                  >
                    {{ t.darkMode }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.codeTheme === 'light' }"
                    @click="setCodeTheme('light')"
                  >
                    {{ t.lightMode }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.codeFont }}</label>
              <div class="setting-control">
                <select
                  class="setting-select"
                  :value="settings.codeFontFamily"
                  @change="(e: Event) => setCodeFontFamily((e.target as HTMLSelectElement).value)"
                >
                  <optgroup label="Presets">
                    <option
                      v-for="font in CODE_FONTS"
                      :key="font.id"
                      :value="font.id"
                      :style="{ fontFamily: font.fontFamily }"
                    >
                      {{ font.label }}
                    </option>
                  </optgroup>
                  <optgroup v-if="fontsLoaded && codeSystemFonts.length > 0" :label="t.systemFonts">
                    <option
                      v-for="font in codeSystemFonts"
                      :key="'sys-' + font.family"
                      :value="font.family"
                      :style="{ fontFamily: font.family }"
                    >
                      {{ font.family }}
                    </option>
                  </optgroup>
                  <optgroup v-if="fontsLoaded && editorSystemFonts.length > 0" :label="t.otherFonts">
                    <option
                      v-for="font in editorSystemFonts"
                      :key="'sys-other-' + font.family"
                      :value="font.family"
                      :style="{ fontFamily: font.family }"
                    >
                      {{ font.family }}
                    </option>
                  </optgroup>
                </select>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.wordWrap }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.codeWordWrap }"
                    @click="settings.codeWordWrap && toggleCodeWordWrap()"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.codeWordWrap }"
                    @click="!settings.codeWordWrap && toggleCodeWordWrap()"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">
                {{ t.mermaidWriteFormat }}
                <span
                  class="setting-help-icon"
                  tabindex="0"
                  role="button"
                  :aria-label="t.mermaidWriteFormatHelp"
                  @mouseenter="(e) => showHelpTip(e, t.mermaidWriteFormatHelp)"
                  @mouseleave="hideHelpTip"
                  @focus="(e) => showHelpTip(e, t.mermaidWriteFormatHelp)"
                  @blur="hideHelpTip"
                >?</span>
              </label>
              <div class="setting-control">
                <select
                  class="setting-select"
                  :value="settings.mermaidWriteFormatId"
                  @change="(e: Event) => setMermaidWriteFormatId((e.target as HTMLSelectElement).value)"
                >
                  <option
                    v-for="fmt in mermaidFormatOptions"
                    :key="fmt.id"
                    :value="fmt.id"
                    :disabled="fmt.id === CUSTOM_FORMAT_ID && !hasCustomFormat"
                  >
                    {{ formatDisplayLabel(fmt) }}
                  </option>
                </select>
              </div>
            </div>

            <div class="setting-row setting-row-stacked">
              <label class="setting-label">
                {{ t.mermaidReadFormats }}
                <span
                  class="setting-help-icon"
                  tabindex="0"
                  role="button"
                  :aria-label="t.mermaidReadFormatsHelp"
                  @mouseenter="(e) => showHelpTip(e, t.mermaidReadFormatsHelp)"
                  @mouseleave="hideHelpTip"
                  @focus="(e) => showHelpTip(e, t.mermaidReadFormatsHelp)"
                  @blur="hideHelpTip"
                >?</span>
              </label>
              <div class="setting-control setting-control-wrap">
                <label
                  v-for="fmt in mermaidFormatOptions"
                  :key="fmt.id"
                  class="setting-checkbox"
                >
                  <input
                    type="checkbox"
                    :checked="settings.enabledReadFormatIds.includes(fmt.id)"
                    :disabled="(fmt.id === CUSTOM_FORMAT_ID && !hasCustomFormat) || fmt.id === settings.mermaidWriteFormatId"
                    @change="(e: Event) => toggleReadFormat(fmt.id, (e.target as HTMLInputElement).checked)"
                  />
                  <span>{{ formatDisplayLabel(fmt) }}</span>
                </label>
              </div>
            </div>

            <div class="setting-row setting-row-stacked">
              <label class="setting-label">
                {{ t.mermaidCustomFormat }}
                <span
                  class="setting-help-icon"
                  tabindex="0"
                  role="button"
                  :aria-label="t.mermaidCustomFormatHelp"
                  @mouseenter="(e) => showHelpTip(e, t.mermaidCustomFormatHelp)"
                  @mouseleave="hideHelpTip"
                  @focus="(e) => showHelpTip(e, t.mermaidCustomFormatHelp)"
                  @blur="hideHelpTip"
                >?</span>
              </label>
              <div class="setting-control setting-control-wrap">
                <input
                  class="setting-input setting-input-narrow"
                  type="text"
                  :placeholder="t.mermaidOpeningDelimiter"
                  :value="customOpenInput"
                  @change="(e: Event) => onCustomChange('open', (e.target as HTMLInputElement).value)"
                />
                <input
                  class="setting-input setting-input-narrow"
                  type="text"
                  :placeholder="t.mermaidClosingDelimiter"
                  :value="customCloseInput"
                  @change="(e: Event) => onCustomChange('close', (e.target as HTMLInputElement).value)"
                />
                <button
                  v-if="hasCustomFormat"
                  type="button"
                  class="setting-button-subtle"
                  @click="clearCustomFormat"
                >
                  {{ t.mermaidCustomFormatClear }}
                </button>
              </div>
            </div>

            <p class="setting-help">{{ t.mermaidDelimiterHint }}</p>

            <!-- Code font preview -->
            <div class="font-preview code-preview" :style="{ fontFamily: `var(--code-font-family)` }">
              <span class="code-token-keyword">const</span> <span class="code-token-name">greeting</span> = <span class="code-token-string">"Hello, World!"</span>;<br>
              <span class="code-token-keyword">function</span> <span class="code-token-function">sum</span>(a, b) { <span class="code-token-keyword">return</span> a + b; }
            </div>
          </div>

          <!-- General Tab -->
          <div v-if="activeTab === 'general'" class="settings-section">
            <div class="setting-row">
              <label class="setting-label">{{ t.autoSave }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.autoSave }"
                    @click="settings.autoSave && toggleAutoSave()"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.autoSave }"
                    @click="!settings.autoSave && toggleAutoSave()"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ t.gitBarSetting }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.gitBarEnabled }"
                    data-testid="git-bar-off"
                    @click="setGitBarEnabled(false)"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.gitBarEnabled }"
                    data-testid="git-bar-on"
                    @click="setGitBarEnabled(true)"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>
            <p class="git-bar-hint">{{ t.gitBarSettingHint }} {{ t.gitBarSettingTrust }}</p>

            <div class="setting-row">
              <label class="setting-label">{{ t.webImagesSetting }}</label>
              <div class="setting-control">
                <div class="toggle-group">
                  <button
                    class="toggle-option"
                    :class="{ active: !settings.loadWebImages }"
                    data-testid="web-images-off"
                    @click="setLoadWebImages(false)"
                  >
                    {{ t.off }}
                  </button>
                  <button
                    class="toggle-option"
                    :class="{ active: settings.loadWebImages }"
                    data-testid="web-images-on"
                    @click="setLoadWebImages(true)"
                  >
                    {{ t.on }}
                  </button>
                </div>
              </div>
            </div>
            <p class="git-bar-hint">{{ t.webImagesSettingHint }}</p>

          </div>

          <!-- Updates Tab -->
          <div v-if="activeTab === 'updates'" class="settings-section">
            <div class="setting-row">
              <label class="setting-label">Version</label>
              <div class="setting-control version-control">
                <span class="version-number">v{{ appVersion }}</span>
                <button class="whats-new-link" @click="emit('showWhatsNew')">
                  {{ t.whatsNew }}
                </button>
              </div>
            </div>

            <div class="setting-divider"></div>

            <div v-if="updatesViaFlatpak" class="setting-row">
              <label class="setting-label">{{ t.updatesTab }}</label>
              <div class="setting-control">
                <span class="update-status">{{ t.flatpakUpdatesNote }}</span>
              </div>
            </div>

            <div v-else class="setting-row">
              <label class="setting-label">{{ t.updatesTab }}</label>
              <div class="setting-control update-check-control">
                <button
                  class="update-check-btn"
                  :disabled="isCheckingForUpdates || isUpdating"
                  @click="checkForUpdatesManual()"
                >
                  <svg v-if="!isCheckingForUpdates" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="1 4 1 10 7 10"/>
                    <path d="M3.51 15a9 9 0 1 0 .49-4"/>
                  </svg>
                  <svg v-else class="spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="12" y1="2" x2="12" y2="6"/>
                    <line x1="12" y1="18" x2="12" y2="22"/>
                    <line x1="4.93" y1="4.93" x2="7.76" y2="7.76"/>
                    <line x1="16.24" y1="16.24" x2="19.07" y2="19.07"/>
                    <line x1="2" y1="12" x2="6" y2="12"/>
                    <line x1="18" y1="12" x2="22" y2="12"/>
                    <line x1="4.93" y1="19.07" x2="7.76" y2="16.24"/>
                    <line x1="16.24" y1="7.76" x2="19.07" y2="4.93"/>
                  </svg>
                  {{ isCheckingForUpdates ? t.checkingForUpdates : t.checkForUpdates }}
                </button>
                <span v-if="noUpdateFound && !isCheckingForUpdates && !updateInfo" class="update-status up-to-date">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="20 6 9 17 4 12"/>
                  </svg>
                  {{ t.upToDate }}
                </span>
                <span v-if="updateInfo && !isUpdating" class="update-status update-available">
                  {{ t.newVersionAvailable }} v{{ updateInfo.version }}
                </span>
              </div>
            </div>

            <div v-if="updateInfo" class="setting-row update-install-row">
              <label class="setting-label"></label>
              <div class="setting-control">
                <button
                  class="update-now-btn"
                  :disabled="isUpdating"
                  @click="downloadAndInstallUpdate()"
                >
                  {{ isUpdating ? t.updating : portableBuild ? t.downloadPortable : t.updateNow }}
                </button>
                <span v-if="portableBuild" class="update-status">{{ t.portableUpdateNote }}</span>
                <div v-if="isUpdating" class="update-progress-bar">
                  <div class="update-progress-fill" :style="{ width: updateProgress + '%' }"></div>
                </div>
                <span v-if="updateError" class="update-error">{{ updateError }}</span>
              </div>
            </div>

            <div class="setting-divider"></div>

            <div class="setting-row">
              <label class="setting-label">{{ t.supportDev }}</label>
              <div class="setting-control">
                <button
                  class="bmc-link"
                  :title="t.supportDevTooltip"
                  @click="openExternal('https://buymeacoffee.com/vesperinio')"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M18 8h1a4 4 0 0 1 0 8h-1"/>
                    <path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/>
                    <line x1="6" y1="2" x2="6" y2="4"/>
                    <line x1="10" y1="2" x2="10" y2="4"/>
                    <line x1="14" y1="2" x2="14" y2="4"/>
                  </svg>
                  <span>{{ t.buyMeACoffee }}</span>
                </button>
              </div>
            </div>
          </div>

          <!-- Layout Tab -->
          <div v-if="activeTab === 'layout'" class="settings-section layout-section">
            <p class="layout-description">{{ t.layoutDescription }}</p>
            <fieldset class="layout-presets">
              <legend>{{ menuLabels.presets }} <span v-if="layoutConfig.preset === 'custom'">— {{ menuLabels.custom }}</span></legend>
              <button v-for="preset in (['full', 'minimal'] as const)" :key="preset"
                type="button" :aria-pressed="layoutConfig.preset === preset"
                :class="{ selected: layoutConfig.preset === preset }" @click="choosePreset(preset)">
                <strong>{{ menuLabels[preset] }}</strong>
                <span>{{ preset === 'full' ? menuLabels.fullDescription : menuLabels.minimalDescription }}</span>
              </button>
            </fieldset>
            <p class="layout-description">{{ menuLabels.menuHint }}</p>

            <template v-for="zoneConfig in layoutZones" :key="zoneConfig.zone">
              <!-- Collapsible hidden section -->
              <div v-if="zoneConfig.zone === 'hidden'" class="layout-zone-header" @click="showHidden = !showHidden">
                <svg :class="{ rotated: showHidden }" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="9 18 15 12 9 6"/>
                </svg>
                <span>{{ t[zoneConfig.labelKey] }}</span>
                <span class="layout-zone-count">({{ zoneItemsMap[zoneConfig.zone].length }})</span>
              </div>

              <div v-else class="layout-zone-header">
                <span>{{ t[zoneConfig.labelKey] }}</span>
                <span class="layout-zone-count">({{ zoneItemsMap[zoneConfig.zone].length }})</span>
              </div>

              <div
                v-if="zoneConfig.zone !== 'hidden' || showHidden"
                :ref="(el: any) => setZoneRef(zoneConfig.zone, el as HTMLElement)"
                class="layout-drop-zone"
                :class="{ 'drop-active': dropTargetZone === zoneConfig.zone && dragSourceZone !== zoneConfig.zone, 'zone-empty': zoneItemsMap[zoneConfig.zone].length === 0 }"
              >
                <div
                  v-for="item in zoneItemsMap[zoneConfig.zone]"
                  :key="item.id"
                  class="layout-item"
                  :class="{ dragging: dragItemId === item.id }"
                  @pointerdown="(e: PointerEvent) => onPointerDown(e, item.id, zoneConfig.zone)"
                >
                  <svg class="drag-handle" width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="8" cy="6" r="2"/><circle cx="16" cy="6" r="2"/>
                    <circle cx="8" cy="12" r="2"/><circle cx="16" cy="12" r="2"/>
                    <circle cx="8" cy="18" r="2"/><circle cx="16" cy="18" r="2"/>
                  </svg>
                  <span class="layout-item-label">{{ getItemLabel(item.id) }}</span>
                  <span class="layout-item-spacer"></span>
                  <span class="layout-move-buttons" @pointerdown.stop>
                    <button
                      v-for="tz in getOtherZones(zoneConfig.zone)"
                      :key="tz"
                      class="layout-move-btn"
                      :title="canPlaceItemIn(item.id, tz)
                        ? `${t.moveTo} ${t[zoneLabelMap[tz]]}`
                        : `${t[zoneLabelMap[tz]]} — not allowed for this item`"
                      :disabled="!canPlaceItemIn(item.id, tz)"
                      @click="moveItemTo(item.id, tz)"
                    >
                      <!-- Arrow icons per zone type -->
                      <svg v-if="tz === 'toolbar'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="12 19 12 5"/><polyline points="5 12 12 5 19 12"/></svg>
                      <svg v-else-if="tz === 'statusbar'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="12 5 12 19"/><polyline points="19 12 12 19 5 12"/></svg>
                      <svg v-else-if="tz === 'leftbar'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="19 12 5 12"/><polyline points="12 5 5 12 12 19"/></svg>
                      <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>
                  </span>
                </div>
                <div v-if="zoneItemsMap[zoneConfig.zone].length === 0" class="layout-zone-empty">
                  &mdash;
                </div>
              </div>
            </template>

            <button class="reset-layout-btn" @click="choosePreset('full')">
              {{ t.resetLayout }}
            </button>
          </div>

          <!-- AI Tab -->
          <div v-if="activeTab === 'ai'" class="settings-section">
            <AiSettingsTab />
          </div>

        </div>
      </div>
    </div>
  </div>
  <Teleport to="body">
    <div
      v-if="activeHelpTip"
      class="help-tooltip-floating"
      :class="`help-tooltip-${activeHelpTip.placement}`"
      :style="{ left: activeHelpTip.x + 'px', top: activeHelpTip.y + 'px' }"
      role="tooltip"
    >
      {{ activeHelpTip.text }}
    </div>
  </Teleport>
  <WorkspaceConfirmDialog v-if="pendingPreset" :title="menuLabels.replaceTitle"
    :message="menuLabels.replaceMessage" :confirm-label="menuLabels.apply" :cancel-label="t.cancel"
    @confirm="confirmPreset" @cancel="pendingPreset = null" />
</template>

<style scoped>
.document-overrides { border: 1px solid var(--border-primary); border-radius: 8px; padding: 12px; margin: 12px 0; }
.git-bar-hint { margin: -4px 0 12px; font-size: 12px; line-height: 1.5; color: var(--text-muted); }
.document-overrides .setting-hint { margin: 8px 0 12px; font-size: 12px; line-height: 1.5; color: var(--text-muted); }
.document-overrides summary { cursor: pointer; font-weight: 600; }
.override-control { display: flex; gap: 8px; align-items: center; min-width: 0; }
.override-control .setting-select { min-width: 0; }
.override-reset { border: 1px solid var(--border-primary); background: var(--bg-secondary); color: var(--text-primary); border-radius: 5px; padding: 4px 8px; cursor: pointer; }
.override-reset:disabled { opacity: .4; cursor: default; }
.reset-all { margin-top: 8px; }
.setting-label small { display: block; color: var(--text-muted); font-weight: normal; }
.style-preview-frame { border: 1px solid var(--border-primary); border-radius: 8px; overflow: auto; max-height: 360px; margin: 16px 0; }

.layout-presets { border: 0; padding: 0; margin: 0 0 16px; display: flex; gap: 12px; }
.layout-presets legend { margin-bottom: 10px; color: var(--text-primary); font-weight: 600; }
.layout-presets button { flex: 1; padding: 14px; text-align: left; border-radius: 8px; border: 1px solid var(--border-primary); background: var(--bg-secondary); color: var(--text-primary); cursor: pointer; }
.layout-presets button.selected { border-color: var(--focus-ring); background: var(--active-bg); }
.layout-presets button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
.layout-presets strong, .layout-presets span { display: block; }
.layout-presets button span { margin-top: 6px; font-size: 12px; line-height: 1.5; color: var(--text-secondary); }

.settings-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: var(--overlay-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
}

.settings-panel:focus { outline: none; }

.settings-panel {
  background: var(--dialog-bg);
  border-radius: 12px;
  width: 600px;
  max-width: 92%;
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}

.settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 20px;
  border-bottom: 1px solid var(--border-primary);
  flex-shrink: 0;
}

.settings-header h3 {
  margin: 0;
  font-size: 16px;
  color: var(--text-primary);
  font-weight: 600;
}

.settings-close-btn {
  background: none;
  border: none;
  cursor: pointer;
  padding: 4px;
  border-radius: 4px;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
}

.settings-close-btn:hover {
  background: var(--hover-bg);
  color: var(--text-primary);
}

.settings-body {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* Tabs */
.settings-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0;
  padding: 0 8px;
  border-bottom: 1px solid var(--border-primary);
  flex-shrink: 0;
}

.settings-tab {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 9px 11px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  transition: all 0.15s;
}

.settings-tab:hover {
  color: var(--text-secondary);
}

.settings-tab.active {
  color: var(--primary);
  border-bottom-color: var(--primary);
}

/* Content */
.settings-content {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px 20px;
}

.settings-section {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 36px;
}

.setting-row-stacked {
  align-items: flex-start;
}

.setting-row-stacked .setting-label {
  padding-top: 6px;
}

.setting-control-wrap {
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}

.setting-checkbox {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 2px 6px;
}

.setting-checkbox input[type="checkbox"]:disabled + span {
  opacity: 0.5;
}

.setting-input-narrow {
  min-width: 0;
  width: 140px;
}

.setting-button-subtle {
  padding: 4px 10px;
  border: 1px solid var(--border-primary);
  background: transparent;
  color: var(--text-secondary);
  border-radius: 6px;
  font-size: 12px;
  cursor: pointer;
}

.setting-button-subtle:hover {
  background: var(--bg-hover);
}

.setting-help-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: 6px;
  border-radius: 50%;
  background: var(--bg-input);
  border: 1px solid var(--border-primary);
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: help;
  user-select: none;
  vertical-align: middle;
}

.setting-help-icon:hover {
  color: var(--text-secondary);
  border-color: var(--border-secondary);
}

.setting-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  white-space: nowrap;
  min-width: 140px;
}

.setting-control {
  display: flex;
  align-items: center;
  flex: 1;
  justify-content: flex-end;
}

.inline-control {
  gap: 10px;
}

/* Select */
.setting-select {
  padding: 6px 10px;
  border: 1px solid var(--border-primary);
  border-radius: 6px;
  background: var(--bg-input);
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  min-width: 200px;
}

.setting-input {
  padding: 6px 10px;
  border: 1px solid var(--border-primary);
  border-radius: 6px;
  background: var(--bg-input);
  font-size: 13px;
  color: var(--text-secondary);
  min-width: 200px;
}

.setting-select:hover,
.setting-input:hover {
  border-color: var(--border-secondary);
}

.setting-select:focus,
.setting-input:focus {
  outline: none;
  border-color: var(--focus-ring);
  box-shadow: 0 0 0 2px var(--focus-ring-alpha);
}

.setting-help {
  margin: -8px 0 0;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.5;
}

/* Range slider */
.setting-range {
  flex: 1;
  max-width: 160px;
  accent-color: var(--primary);
  cursor: pointer;
}

.range-value {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  min-width: 40px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

/* Toggle group */
.toggle-group {
  display: flex;
  background: var(--radio-group-bg, var(--bg-tertiary));
  border-radius: 6px;
  padding: 2px;
  gap: 2px;
}

.toggle-option {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px 12px;
  border-radius: 4px;
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  transition: all 0.15s;
  white-space: nowrap;
}

.toggle-option:hover {
  color: var(--text-secondary);
}

.toggle-option.active {
  background: var(--radio-active-bg, var(--bg-primary));
  color: var(--text-primary);
  box-shadow: var(--radio-active-shadow, 0 1px 3px rgba(0,0,0,0.1));
}

/* Font preview */
.font-preview {
  margin-top: 4px;
  padding: 14px 16px;
  background: var(--bg-secondary);
  border: 1px solid var(--border-primary);
  border-radius: 8px;
  color: var(--text-secondary);
}

.code-preview {
  background: var(--code-editor-bg);
  color: var(--code-editor-text);
  font-family: var(--code-font-family);
}

.code-token-keyword {
  color: var(--code-preview-keyword);
}

.code-token-name {
  color: var(--code-preview-name);
}

.code-token-string {
  color: var(--code-preview-string);
}

.code-token-function {
  color: var(--code-preview-function);
}

/* Divider */
.setting-divider {
  border-top: 1px solid var(--border-primary);
  margin: 4px 0;
}

/* Version & What's new */
.version-control {
  gap: 12px;
}

.version-number {
  font-size: 13px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.whats-new-link {
  background: none;
  border: none;
  color: var(--primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  padding: 0;
  transition: opacity 0.15s;
}

.whats-new-link:hover {
  opacity: 0.8;
  text-decoration: underline;
}

/* Subtle support-the-developer button. Stays muted until hovered so it
   never demands attention on first open of Settings. */
.bmc-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  background: transparent;
  border: 1px solid var(--border-primary);
  border-radius: 999px;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.bmc-link:hover {
  background: var(--hover-bg);
  border-color: var(--primary);
  color: var(--primary);
}
.bmc-link svg {
  flex-shrink: 0;
}

/* Updates Tab */
.update-check-control {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.update-check-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 12px;
  font-size: 12px;
  border: 1px solid var(--border-primary);
  border-radius: 5px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  cursor: pointer;
  transition: background 0.12s, border-color 0.12s;
}
.update-check-btn:hover:not(:disabled) {
  background: var(--hover-bg);
  border-color: var(--primary);
}
.update-check-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.update-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
}
.update-status.up-to-date {
  color: #16a34a;
}
html.dark .update-status.up-to-date {
  color: #4ade80;
}
.update-status.update-available {
  color: var(--primary);
  font-weight: 500;
}

.update-install-row .setting-control {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.update-now-btn {
  padding: 5px 14px;
  font-size: 12px;
  font-weight: 500;
  border: 1px solid var(--primary);
  border-radius: 5px;
  background: var(--primary);
  color: #fff;
  cursor: pointer;
  transition: opacity 0.12s;
}
.update-now-btn:disabled {
  opacity: 0.7;
  cursor: default;
}

.update-progress-bar {
  flex: 1;
  min-width: 80px;
  max-width: 160px;
  height: 4px;
  background: var(--bg-tertiary);
  border-radius: 2px;
  overflow: hidden;
}
.update-progress-fill {
  height: 100%;
  background: var(--primary);
  border-radius: 2px;
  transition: width 0.2s ease;
}

.update-error {
  font-size: 11px;
  color: var(--danger);
}

@keyframes spin {
  to { transform: rotate(360deg); }
}
.spin {
  animation: spin 0.9s linear infinite;
}

/* Layout Tab */
.layout-section {
  gap: 8px !important;
}

.layout-description {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0 0 4px 0;
}

.layout-zone-header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  padding: 4px 0;
  cursor: default;
  user-select: none;
}

.layout-zone-header svg {
  transition: transform 0.15s;
  color: var(--text-muted);
}

.layout-zone-header svg.rotated {
  transform: rotate(90deg);
}

.layout-zone-header:has(svg) {
  cursor: pointer;
}

.layout-zone-count {
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
}

.layout-drop-zone {
  min-height: 40px;
  padding: 6px;
  border: 2px dashed var(--border-primary);
  border-radius: 8px;
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  gap: 2px;
  transition: all 0.2s;
}

.layout-drop-zone.drop-active {
  border-color: var(--primary);
  background: var(--focus-ring-alpha, rgba(59, 130, 246, 0.08));
  border-style: solid;
}

.layout-drop-zone.zone-empty {
  justify-content: center;
  align-items: center;
}

.layout-zone-empty {
  font-size: 12px;
  color: var(--text-faint);
  padding: 4px 8px;
}

.layout-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  background: var(--bg-primary);
  border: 1px solid var(--border-primary);
  border-radius: 6px;
  font-size: 12px;
  cursor: grab;
  user-select: none;
  touch-action: none;
  transition: all 0.15s;
}

.layout-item:hover {
  border-color: var(--border-secondary);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.layout-item.dragging {
  opacity: 0.3;
}

.layout-item:active {
  cursor: grabbing;
}

/* Ghost element for pointer-based drag */
:global(.layout-ghost) {
  position: fixed;
  z-index: 99999;
  pointer-events: none;
  opacity: 0.85;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  transform: scale(1.02);
  background: var(--bg-primary, #fff);
  border: 1px solid var(--primary, #3b82f6);
  border-radius: 6px;
  padding: 4px 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.drag-handle {
  color: var(--text-faint);
  flex-shrink: 0;
}

.layout-item-label {
  color: var(--text-secondary);
  font-weight: 500;
  white-space: nowrap;
}

.layout-item-spacer {
  flex: 1;
}

.layout-move-buttons {
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.15s;
}

.layout-item:hover .layout-move-buttons {
  opacity: 1;
}

.layout-move-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--border-primary);
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all 0.15s;
}

.layout-move-btn:hover {
  background: var(--hover-bg);
  border-color: var(--primary);
  color: var(--primary);
}

.reset-layout-btn {
  margin-top: 8px;
  padding: 6px 16px;
  border: 1px solid var(--border-primary);
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s;
  align-self: flex-start;
}

.reset-layout-btn:hover {
  background: var(--hover-bg);
  border-color: var(--border-secondary);
  color: var(--text-primary);
}

/* ===== Workspace section ===== */
.setting-row.workspace-setting {
  align-items: flex-start;
}

.workspace-controls {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: stretch;
  flex: 1;
  min-width: 0;
}

.workspace-current {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.workspace-current-path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--code-font-family, monospace);
  background: var(--bg-tertiary);
  padding: 4px 8px;
  border-radius: 4px;
}

.workspace-empty {
  font-size: 12px;
  color: var(--text-muted);
  font-style: italic;
}

.workspace-primary {
  align-self: flex-start;
  background: var(--primary);
  color: white;
  border: none;
  padding: 6px 14px;
  font-size: 13px;
  border-radius: 6px;
  cursor: pointer;
}

.workspace-primary:hover {
  background: var(--primary-hover);
}

.workspace-secondary {
  background: none;
  border: 1px solid var(--border-secondary);
  color: var(--text-secondary);
  padding: 4px 10px;
  font-size: 12px;
  border-radius: 4px;
  cursor: pointer;
  flex-shrink: 0;
}

.workspace-secondary:hover {
  background: var(--hover-bg);
  color: var(--text-primary);
}

.workspace-recents {
  border-top: 1px dashed var(--border-primary);
  padding-top: 8px;
}

.workspace-recents-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
}

.workspace-recents-header > span {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.workspace-link-btn {
  background: none;
  border: none;
  color: var(--text-muted);
  font-size: 11px;
  cursor: pointer;
}

.workspace-link-btn:hover {
  color: var(--primary);
}

.workspace-recent-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 4px;
  border-radius: 4px;
}

.workspace-recent-item:hover {
  background: var(--hover-bg);
}

.workspace-recent-path {
  flex: 1;
  font-size: 12px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.workspace-recent-path:hover {
  color: var(--primary);
}

.workspace-remove-btn {
  background: none;
  border: none;
  color: var(--text-faint);
  font-size: 16px;
  width: 20px;
  height: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  border-radius: 4px;
}

.workspace-remove-btn:hover {
  color: var(--danger);
  background: var(--danger-text-bg);
}
</style>

<style>
/* Unscoped because the help tooltip is teleported to <body>, outside the
   component subtree where scoped styles apply. */
.help-tooltip-floating {
  position: fixed;
  z-index: 99999;
  max-width: 340px;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.97);
  color: #e2e8f0;
  font-size: 12px;
  line-height: 1.5;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255, 255, 255, 0.08);
  pointer-events: none;
}

html:not(.dark) .help-tooltip-floating {
  background: #1e293b;
  color: #f1f5f9;
}
</style>

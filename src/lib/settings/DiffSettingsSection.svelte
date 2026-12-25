<script lang="ts">
  import type { CompareViewerSettings, ViewMode } from '../types'
  import NumberRow from './NumberRow.svelte'
  import SelectRow from './SelectRow.svelte'
  import ToggleRow from './ToggleRow.svelte'
  import { PIERRE_SETTING_LABELS } from './pierre-setting-labels'

  const labels = PIERRE_SETTING_LABELS

  export let activeSection: string = 'layout'
  export let viewMode: ViewMode
  export let viewerSettings: CompareViewerSettings
  export let onSetViewMode: (viewMode: ViewMode) => void
  export let onSetViewerSettings: (settings: CompareViewerSettings) => void

  function updateViewerSettings(patch: Partial<CompareViewerSettings>) {
    onSetViewerSettings({ ...viewerSettings, ...patch })
  }

  const lineDiffTypeOptions = [
    { value: 'word-alt', label: 'Word alt' },
    { value: 'word', label: 'Word' },
    { value: 'char', label: 'Character' },
    { value: 'none', label: 'None' },
  ]

  const diffIndicatorOptions = [
    { value: 'bars', label: 'Bars' },
    { value: 'classic', label: 'Classic' },
    { value: 'none', label: 'None' },
  ]

  const hunkSeparatorOptions = [
    { value: 'line-info', label: 'Line info' },
    { value: 'line-info-basic', label: 'Line info basic' },
    { value: 'metadata', label: 'Metadata' },
    { value: 'simple', label: 'Simple' },
  ]

  const highlighterOptions = [
    { value: 'shiki-js', label: 'Shiki JS' },
    { value: 'shiki-wasm', label: 'Shiki WASM' },
  ]

  const lineHoverOptions = [
    { value: 'disabled', label: 'Disabled' },
    { value: 'both', label: 'Line and number' },
    { value: 'line', label: 'Line' },
    { value: 'number', label: 'Number' },
  ]
</script>

{#if activeSection === 'layout'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <div class="settings-row settings-row-span-full">
        <div class="settings-row-copy">
          <strong>{labels.diffStyle.label}</strong>
          <p>{labels.diffStyle.description}</p>
        </div>
        <div class="settings-control">
          <button
            aria-label={viewMode === 'sideBySide' ? 'Switch to unified view' : 'Switch to split view'}
            aria-pressed={viewMode === 'unified'}
            class="secondary settings-view-mode-toggle"
            type="button"
            on:click={() => onSetViewMode(viewMode === 'sideBySide' ? 'unified' : 'sideBySide')}
          >
            {#if viewMode === 'sideBySide'}
              <svg aria-hidden="true" class="view-mode-icon" viewBox="0 0 16 16">
                <rect x="2.5" y="3" width="4.2" height="10" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3" />
                <rect x="9.3" y="3" width="4.2" height="10" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3" />
              </svg>
              <span>Split</span>
            {:else}
              <svg aria-hidden="true" class="view-mode-icon" viewBox="0 0 16 16">
                <rect x="2.5" y="3" width="11" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3" />
                <path d="M4.8 5.5h6.4M4.8 8h6.4M4.8 10.5h4.2" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.3" />
              </svg>
              <span>Unified</span>
            {/if}
          </button>
        </div>
      </div>

      <ToggleRow
        {...labels.overflow}
        checked={viewerSettings.codeOverflow === 'wrap'}
        onToggle={() => updateViewerSettings({ codeOverflow: viewerSettings.codeOverflow === 'wrap' ? 'scroll' : 'wrap' })}
      />

      <ToggleRow
        {...labels.expandUnchanged}
        checked={viewerSettings.expandUnchanged}
        onToggle={() => updateViewerSettings({ expandUnchanged: !viewerSettings.expandUnchanged })}
      />

      <NumberRow
        {...labels.collapsedContextThreshold}
        min={0} max={500}
        value={viewerSettings.collapsedContextThreshold}
        onChange={(value) => updateViewerSettings({ collapsedContextThreshold: value })}
      />

      <NumberRow
        {...labels.expansionLineCount}
        min={1} max={5000}
        value={viewerSettings.expansionLineCount}
        onChange={(value) => updateViewerSettings({ expansionLineCount: value })}
      />

      <ToggleRow
        {...labels.stickyHeader}
        checked={viewerSettings.stickyHeader}
        onToggle={() => updateViewerSettings({ stickyHeader: !viewerSettings.stickyHeader })}
      />
    </div>
  </section>
{/if}

{#if activeSection === 'rendering'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <SelectRow
        {...labels.lineDiffType}
        options={lineDiffTypeOptions}
        value={viewerSettings.lineDiffType}
        onChange={(value) => updateViewerSettings({ lineDiffType: value as CompareViewerSettings['lineDiffType'] })}
      />

      <SelectRow
        {...labels.diffIndicators}
        options={diffIndicatorOptions}
        value={viewerSettings.diffIndicators}
        onChange={(value) => updateViewerSettings({ diffIndicators: value as CompareViewerSettings['diffIndicators'] })}
      />

      <SelectRow
        {...labels.hunkSeparators}
        options={hunkSeparatorOptions}
        value={viewerSettings.hunkSeparators}
        onChange={(value) => updateViewerSettings({ hunkSeparators: value as CompareViewerSettings['hunkSeparators'] })}
      />

      <ToggleRow
        {...labels.disableLineNumbers}
        checked={!viewerSettings.disableLineNumbers}
        onToggle={() => updateViewerSettings({ disableLineNumbers: !viewerSettings.disableLineNumbers })}
      />

      <ToggleRow
        {...labels.disableFileHeader}
        checked={!viewerSettings.disableFileHeader}
        onToggle={() => updateViewerSettings({ disableFileHeader: !viewerSettings.disableFileHeader })}
      />

      <ToggleRow
        {...labels.disableBackground}
        checked={!viewerSettings.disableBackground}
        onToggle={() => updateViewerSettings({ disableBackground: !viewerSettings.disableBackground })}
      />
    </div>
  </section>
{/if}

{#if activeSection === 'syntax'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <ToggleRow
        {...labels.useTokenTransformer}
        checked={viewerSettings.syntaxMode === 'shiki'}
        onToggle={() => updateViewerSettings({ syntaxMode: viewerSettings.syntaxMode === 'shiki' ? 'plain' : 'shiki' })}
      />

      <SelectRow
        {...labels.preferredHighlighter}
        options={highlighterOptions}
        value={viewerSettings.preferredHighlighter}
        onChange={(value) => updateViewerSettings({ preferredHighlighter: value as CompareViewerSettings['preferredHighlighter'] })}
      />

      <NumberRow
        {...labels.tokenizeMaxLineLength}
        min={0} max={20000}
        value={viewerSettings.tokenizeMaxLineLength}
        onChange={(value) => updateViewerSettings({ tokenizeMaxLineLength: value })}
      />

      <NumberRow
        {...labels.tokenizeMaxLength}
        min={0} max={1000000}
        value={viewerSettings.tokenizeMaxLength}
        onChange={(value) => updateViewerSettings({ tokenizeMaxLength: value })}
      />

      <NumberRow
        {...labels.maxLineDiffLength}
        min={0} max={20000}
        value={viewerSettings.maxLineDiffLength}
        onChange={(value) => updateViewerSettings({ maxLineDiffLength: value })}
      />
    </div>
  </section>
{/if}

{#if activeSection === 'mouse'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <SelectRow
        {...labels.lineHoverHighlight}
        options={lineHoverOptions}
        value={viewerSettings.lineHoverHighlight}
        onChange={(value) => updateViewerSettings({ lineHoverHighlight: value as CompareViewerSettings['lineHoverHighlight'] })}
      />

      <ToggleRow
        {...labels.tokenHover}
        checked={viewerSettings.tokenHover}
        onToggle={() => updateViewerSettings({ tokenHover: !viewerSettings.tokenHover })}
      />

      <ToggleRow
        {...labels.enableGutterUtility}
        checked={viewerSettings.enableGutterUtility}
        onToggle={() => updateViewerSettings({ enableGutterUtility: !viewerSettings.enableGutterUtility })}
      />

      <ToggleRow
        {...labels.enableLineSelection}
        checked={viewerSettings.enableLineSelection}
        onToggle={() => updateViewerSettings({ enableLineSelection: !viewerSettings.enableLineSelection })}
      />
    </div>
  </section>
{/if}


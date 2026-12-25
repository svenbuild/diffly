<script lang="ts">
  import type { CompareTreeSettings } from '../types'
  import NumberRow from './NumberRow.svelte'
  import SelectRow from './SelectRow.svelte'
  import ToggleRow from './ToggleRow.svelte'
  import { PIERRE_SETTING_LABELS } from './pierre-setting-labels'

  const labels = PIERRE_SETTING_LABELS

  export let activeSection: string = 'structure'
  export let treeSettings: CompareTreeSettings
  export let onSetTreeSettings: (settings: CompareTreeSettings) => void

  function updateTreeSettings(patch: Partial<CompareTreeSettings>) {
    onSetTreeSettings({ ...treeSettings, ...patch })
  }

  const sortModeOptions = [
    { value: 'path', label: 'Path order' },
    { value: 'default', label: 'Pierre default' },
  ]

  const iconSetOptions = [
    { value: 'complete', label: 'Complete (colored)' },
    { value: 'standard', label: 'Standard' },
    { value: 'minimal', label: 'Minimal' },
  ]

  const initialExpansionOptions = [
    { value: 'closed', label: 'Closed' },
    { value: 'open', label: 'Open' },
    { value: 'depth', label: 'Depth' },
  ]

  const densityOptions = [
    { value: 'compact', label: 'Compact' },
    { value: 'default', label: 'Default' },
    { value: 'relaxed', label: 'Relaxed' },
    { value: 'custom', label: 'Custom' },
  ]

  const searchModeOptions = [
    { value: 'expand-matches', label: 'Expand matches' },
    { value: 'collapse-non-matches', label: 'Collapse non-matches' },
    { value: 'hide-non-matches', label: 'Hide non-matches' },
  ]

  const searchBlurBehaviorOptions = [
    { value: 'close', label: 'Close' },
    { value: 'retain', label: 'Retain' },
  ]
</script>

{#if activeSection === 'structure'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <SelectRow
        label="Sort mode" description="Use Diffly path order or Pierre's default tree sorter."
        options={sortModeOptions}
        value={treeSettings.sortMode}
        onChange={(value) => updateTreeSettings({ sortMode: value as CompareTreeSettings['sortMode'] })}
      />

      <SelectRow
        {...labels.iconSet}
        options={iconSetOptions}
        value={treeSettings.iconSet}
        onChange={(value) => updateTreeSettings({ iconSet: value as CompareTreeSettings['iconSet'] })}
      />

      <ToggleRow
        {...labels.coloredIcons}
        checked={treeSettings.coloredIcons}
        onToggle={() => updateTreeSettings({ coloredIcons: !treeSettings.coloredIcons })}
      />

      <SelectRow
        {...labels.initialExpansion}
        options={initialExpansionOptions}
        value={treeSettings.initialExpansion}
        onChange={(value) => updateTreeSettings({ initialExpansion: value as CompareTreeSettings['initialExpansion'] })}
      />

      {#if treeSettings.initialExpansion === 'depth'}
        <NumberRow
          label="Expansion depth" description="How many directory levels Pierre opens initially."
          min={0} max={12}
          value={treeSettings.initialExpansionDepth}
          onChange={(value) => updateTreeSettings({ initialExpansionDepth: value })}
        />
      {/if}

      <ToggleRow
        {...labels.flattenEmptyDirectories}
        checked={treeSettings.flattenEmptyDirectories}
        onToggle={() => updateTreeSettings({ flattenEmptyDirectories: !treeSettings.flattenEmptyDirectories })}
      />

      <ToggleRow
        {...labels.stickyFolders}
        checked={treeSettings.stickyFolders}
        onToggle={() => updateTreeSettings({ stickyFolders: !treeSettings.stickyFolders })}
      />

      <ToggleRow
        {...labels.showUnmodified}
        checked={treeSettings.showUnmodified}
        onToggle={() => updateTreeSettings({ showUnmodified: !treeSettings.showUnmodified })}
      />
    </div>
  </section>
{/if}

{#if activeSection === 'density'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <SelectRow
        {...labels.density}
        options={densityOptions}
        value={treeSettings.density}
        onChange={(value) => updateTreeSettings({ density: value as CompareTreeSettings['density'] })}
      />

      {#if treeSettings.density === 'custom'}
        <NumberRow
          label="Custom density" description="Unitless Pierre density scale."
          min={0.5} max={2} step={0.1}
          value={treeSettings.customDensity}
          onChange={(value) => updateTreeSettings({ customDensity: value })}
        />
      {/if}

      <NumberRow
        {...labels.itemHeight}
        min={18} max={60}
        value={treeSettings.itemHeight}
        onChange={(value) => updateTreeSettings({ itemHeight: value })}
      />
    </div>
  </section>
{/if}

{#if activeSection === 'search'}
  <section class="settings-group compare-section-card">
    <div class="settings-group-grid">
      <ToggleRow
        {...labels.search}
        checked={treeSettings.search}
        onToggle={() => updateTreeSettings({ search: !treeSettings.search })}
      />

      <SelectRow
        {...labels.fileTreeSearchMode}
        options={searchModeOptions}
        value={treeSettings.searchMode}
        onChange={(value) => updateTreeSettings({ searchMode: value as CompareTreeSettings['searchMode'] })}
      />

      <SelectRow
        {...labels.searchBlurBehavior}
        options={searchBlurBehaviorOptions}
        value={treeSettings.searchBlurBehavior}
        onChange={(value) => updateTreeSettings({ searchBlurBehavior: value as CompareTreeSettings['searchBlurBehavior'] })}
      />
    </div>
  </section>
{/if}

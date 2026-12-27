<script lang="ts">
  import { onMount, tick } from 'svelte'
  import AppTopBar from '../AppTopBar.svelte'
  import CompareLoadingOverlay from '../compare/CompareLoadingOverlay.svelte'
  import CompareDirectorySidebar from '../compare/CompareDirectorySidebar.svelte'
  import ToolbarSvgIcon from '../components/ToolbarSvgIcon.svelte'
  import GitScopeTabs from '../compare/GitScopeTabs.svelte'
  import { reviewModeEnabled } from '../compare/review-mode'
  import { sourceActions } from '../compare/source-actions'
  import { compareSourceKind } from '../actions/compare-actions'
  import backIconUrl from '../assets/icons/toolbar-back.svg'
  import collapseAllIconUrl from '../assets/icons/toolbar-collapse-all.svg'
  import expandAllIconUrl from '../assets/icons/toolbar-expand-all.svg'
  import reloadIconUrl from '../assets/icons/toolbar-reload.svg'
  import settingsIconUrl from '../assets/icons/toolbar-settings.svg'
  import type { AppearanceSettings } from '../theme'
  import type {
    CompareMode,
    CompareOptions,
    CompareTreeSettings,
    CompareViewerSettings,
    DiffSource,
    DiffStatsSnapshot,
    DirectoryDetailLoader,
    DirectoryEntryResult,
    FileDiffResult,
    GitWorkingTreeScope,
    SystemMonitorSnapshot,
    ViewMode,
    DocumentTarget,
  } from '../types'
  import type { SettingsSection, Side } from '../ui-types'
  import type { UpdateIndicatorState } from '../app/update-controller'
  import { finishCompareTimingOnNextFrame, type CompareLoadingState } from '../app/compare-timing'
  import { createCodeZoomGestureState, resolveCodeZoomStep } from '../app/code-font-zoom'
  import UpdateIndicator from './UpdateIndicator.svelte'
  import {
    activeWorkspaceDocument,
    dirtyDocumentCount,
    documentWorkspace,
    setWorkspaceMode,
    workspaceDocumentId,
  } from '../workspace/document-store'
  import { workspaceDocumentController } from '../workspace/document-controller'
  import SearchPanel from '../search/SearchPanel.svelte'
  import { comparisonSearch, type SearchResult } from '../search/search-store'
  import { matchInEntries, matchInDiffs, workspaceSearchController } from '../search/search-controller'
  import ReviewWorkspacePanel from '../review/ReviewWorkspacePanel.svelte'
  import { STARTED_RESOLUTION_MESSAGE, workspaceConflictController } from '../conflicts/conflict-controller'
  import { conflictStore } from '../conflicts/conflict-store'
  import { listReviewThreadCounts, undoWorkspaceOperation } from '../api'
  import { fileDropZone } from '../app/file-drop'
  import type { ReviewThreadCount } from '../review-types'

  export let isActiveScreen = true
  export let updateIndicatorState: UpdateIndicatorState
  export let showUpdateIndicator = false
  export let updateIndicatorTitle = ''
  export let openUpdateSettings: () => void
  export let mode: CompareMode = 'directory'
  export let compareSidebarWidth = 212
  export let compareSurfaceTransitioning = false
  export let compareLoadingState: CompareLoadingState = {
    active: false,
    elapsedMs: 0,
    label: '',
    stage: '',
    startedAt: 0,
  }
  export let selectedRelativePath = ''
  export let activeDiffSource: DiffSource | null = null
  export let activeDiffSessionId: string | null = null
  export let viewMode: ViewMode = 'sideBySide'
  export let textDiffActive = false
  export let toggleViewMode: () => void
  export let loading = false
  export let pickerLoading = false
  export let swapComparedSides: () => Promise<void>
  export let openExternalUrl: (url: string) => void = () => {}
  export let compareNeedsRefresh = false
  export let runCompare: () => Promise<void> | void
  export let refreshSession: (invalidateRelativePath?: string) => Promise<void> | void = runCompare
  export let openSettings: (section?: SettingsSection) => void
  export let goToSetup: () => void
  export let errorMessage = ''
  export let compareSidebarResizeActive = false
  export let PierreDirectoryTreeComponent: typeof import('../compare/PierreDirectoryTree.svelte').default | null = null
  export let CompareViewerComponent: typeof import('../compare/CompareViewer.svelte').default | null = null
  export let WorkspaceEditorComponent: typeof import('../workspace/WorkspaceEditor.svelte').default | null = null
  export let MergeConflictViewerComponent: typeof import('../conflicts/MergeConflictViewer.svelte').default | null = null
  export let directoryEntries: DirectoryEntryResult[] = []
  export let directoryEntriesRevision = 0
  export let treeSettings: CompareTreeSettings
  export let appearanceSettings: AppearanceSettings
  export let resolvedThemeMode: 'light' | 'dark'
  export let selectEntry: (entry: DirectoryEntryResult) => Promise<void>
  export let gitScope: GitWorkingTreeScope = 'all'
  /** The entries of all tabs. */
  export let gitScopeDirectoryEntries: DirectoryEntryResult[] = []
  export let gitScopeCounts: Record<GitWorkingTreeScope, number> = {
    all: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
  }
  export let setGitScope: (scope: GitWorkingTreeScope) => void = () => {}
  export let resetCompareSidebarWidth: () => void
  export let startCompareSidebarResize: (event: PointerEvent) => void
  export let activeDiff: FileDiffResult | null = null
  export let detailLoader: DirectoryDetailLoader = { kind: 'localPaths' }
  export let emptyMessage = 'No file changes.'
  export let directoryScrollTargetRevision = 0
  export let viewerSettings: CompareViewerSettings
  export let compareRevision = 0
  export let invalidatedEntryPath = ''
  export let invalidatedEntryRevision = 0
  export let leftPath = ''
  export let rightPath = ''
  export let activeCompareOptions: CompareOptions
  export let diffStats: DiffStatsSnapshot
  export let systemMonitor: SystemMonitorSnapshot
  export let onDiffStatsChange: (stats: DiffStatsSnapshot) => void
  export let onSystemMonitorChange: (stats: SystemMonitorSnapshot) => void
  export let onSetCodeFontSize: (value: number) => void
  export let onDropPaths: (side: Side, paths: string[]) => Promise<void>
  export let getDetailBasesForPath: (prefixedPath: string) => {
    leftBase: string
    rightBase: string
    relativePath: string
  }

  const codeZoomGesture = createCodeZoomGestureState()
  let compareDropSide: Side | null = null
  let compareDropOverlay: { left: number; top: number; width: number; height: number } | null = null
  let activeSidebarPanel: 'diffStats' | 'systemMonitor' | null = null
  let directoryDiffsAllCollapsed = false
  let collapseAllRevision = 0
  let expandAllRevision = 0
  let toolbarReloadPending = false
  $: reloading = toolbarReloadPending || compareLoadingState.active
  let canUndoResolution = false
  let resolutionError = ''
  let reviewPanelOpen = false
  let reviewDetailsOpen = false
  let undoReviewSession = ''
  let undoReviewBusy = false
  let undoReviewError = ''
  let saveAllError = ''
  let saveAllErrorSession: string | null = null
  $: if (saveAllError && (saveAllErrorSession !== activeDiffSessionId || $dirtyDocumentCount === 0)) saveAllError = ''
  $: if (undoReviewSession && undoReviewSession !== activeDiffSessionId) undoReviewSession = ''
  let editSide: 'left' | 'right' = 'right'
  let editSurface: 'diff' | 'file' = 'diff'
  let editorOpenError = ''
  let requestedEditableKey = ''
  let settledDocumentKey = ''
  let reviewThreadCounts: Record<string, ReviewThreadCount> = {}
  let reviewThreadCountsSession = ''
  let reviewThreadCountsGeneration = 0
  let reviewThreadCountsRevision = 0

  $: showGitScopeTabs =
    mode === 'directory' &&
    activeDiffSource?.kind === 'git' &&
    activeDiffSource.selection.kind === 'workingTree'

  $: srcActions = sourceActions(activeDiffSource)

  $: reviewSourceKind = compareSourceKind(activeDiffSource)
  $: sidebarDirectoryEntries = directoryEntries.map((entry) => ({
    ...entry,
    reviewThreadCount: entry.diffEntryId ? reviewThreadCounts[entry.diffEntryId] : undefined,
  }))
  $: sidebarEntriesRevision = directoryEntriesRevision * 1_000_000 + reviewThreadCountsRevision
  $: if (activeDiffSessionId !== reviewThreadCountsSession) {
    reviewThreadCountsSession = activeDiffSessionId ?? ''
    reviewThreadCounts = {}
    if (activeDiffSessionId) void loadReviewThreadCounts(activeDiffSessionId)
  }
  $: selectedEntry = directoryEntries.find((entry) => entry.relativePath === selectedRelativePath) ?? null
  $: selectedEntryId = mode === 'file' ? 'file' : selectedEntry?.diffEntryId ?? null
  $: hunkEntryId = gitScope === 'all' && selectedEntry?.diffEntryAliasIds?.length === 1
    ? selectedEntry.diffEntryAliasIds[0]!
    : selectedEntryId
  $: canEditSelected = mode === 'file'
    ? textDiffActive
    : Boolean(selectedEntry && !selectedEntry.binary && (
      selectedEntry.capabilities?.editLeft ||
      selectedEntry.capabilities?.editRight ||
      selectedEntry.capabilities?.editIndex ||
      selectedEntry.capabilities?.saveAs
    ))
  $: showHunkReviewPanel =
    reviewPanelOpen && reviewDetailsOpen &&
    $documentWorkspace.mode === 'review' &&
    !$comparisonSearch.open &&
    Boolean(activeDiffSessionId && selectedEntryId)

  $: hunkReviewSourceKind = activeDiffSource?.kind === 'local'
    ? 'local' as const
    : activeDiffSource?.kind === 'git' && activeDiffSource.selection.kind === 'workingTree'
      ? 'git' as const
      : 'readOnly' as const

  // The conflict view stays on screen while it holds a started resolution, or that would be lost.
  $: selectedConflictId = selectedEntry?.diffEntryStatus === 'conflicted' ? selectedEntryId : null
  $: conflictStarted = Boolean($conflictStore) && workspaceConflictController.hasStartedResolution()

  $: if (!conflictStarted && resolutionError === STARTED_RESOLUTION_MESSAGE) resolutionError = ''

  function keepsStartedResolution() {
    if (conflictStarted) resolutionError = STARTED_RESOLUTION_MESSAGE
    return conflictStarted
  }

  function selectWorkspaceMode(nextMode: 'review' | 'edit' | 'resolve') {
    if (nextMode !== 'resolve' && keepsStartedResolution()) return false
    if (nextMode !== 'edit') workspaceDocumentController.cancelPendingOpen()
    setWorkspaceMode(nextMode)
    if (nextMode !== 'review') reviewPanelOpen = false
    return true
  }

  $: reviewModeEnabled.set(reviewPanelOpen && $documentWorkspace.mode === 'review')
  // The error belongs to an earlier step, so it goes away once the user moves on.
  $: resolutionPlace = `${$documentWorkspace.mode}:${selectedRelativePath}`
  $: resolutionPlace, resolutionError = ''
  $: editableKey = `${activeDiffSessionId}:${selectedEntryId}:${editSide}:${gitScope}`
  // Discarding closed the document, but then the reload failed or only the settings opened: the same file is still selected.
  $: if ((errorMessage || !isActiveScreen) && !loading && !editorOpenError && !$activeWorkspaceDocument && !$documentWorkspace.loading) {
    requestedEditableKey = ''
  }
  $: if ($documentWorkspace.mode === 'edit') {
    if (requestedEditableKey !== editableKey) {
      requestedEditableKey = editableKey
      void openSelectedDocument(editSide)
    }
  } else requestedEditableKey = ''
  // The diff list ends the loading state, but it is not on screen in these modes.
  $: if (
    compareLoadingState.active &&
    !loading &&
    ($documentWorkspace.mode === 'resolve' ||
      ($documentWorkspace.mode === 'edit' && !$documentWorkspace.loading && (editorOpenError ||
        settledDocumentKey === `${$activeWorkspaceDocument?.id}:${activeDiffSessionId}:${selectedEntryId}`)))
  ) finishCompareTimingOnNextFrame('editor-ready')

  async function openSelectedDocument(side: 'left' | 'right' = editSide) {
    const requestKey = requestedEditableKey
    const target = selectedDocumentTarget(side)
    editorOpenError = ''
    if (!target) { editorOpenError = 'Select a text file to edit.'; return }
    try {
      await workspaceDocumentController.open(target)
      if (requestKey === requestedEditableKey) editorOpenError = ''
    } catch (error) {
      if (requestKey === requestedEditableKey && $documentWorkspace.mode === 'edit') {
        editorOpenError = error instanceof Error ? error.message : 'Unable to open this file for editing.'
      }
    }
  }

  function selectedDocumentTarget(side: 'left' | 'right'): DocumentTarget | null {
    if (!activeDiffSessionId || !activeDiffSource) return null
    const entryId = selectedEntryId
    if (!entryId) return null

    if (activeDiffSource.kind === 'local') {
      return { kind: 'local', sessionId: activeDiffSessionId, entryId, side }
    }
    if (activeDiffSource.kind === 'git' && activeDiffSource.selection.kind === 'workingTree') {
      return gitScope === 'staged'
        ? { kind: 'gitIndex', sessionId: activeDiffSessionId, entryId }
        : { kind: 'gitWorktree', sessionId: activeDiffSessionId, entryId }
    }
    return {
      kind: 'scratch',
      sourceSessionId: activeDiffSessionId,
      sourceEntryId: entryId,
      sourceSide: side,
    }
  }

  async function saveAllDocuments() {
    saveAllError = ''
    saveAllErrorSession = activeDiffSessionId
    try {
      const result = await workspaceDocumentController.saveAll()
      if (result?.ok) await runCompare()
      else if (result && !('canceled' in result)) saveAllError = `Save failed: ${result.error.code}`
    } catch (error) {
      saveAllError = error instanceof Error ? error.message : String(error)
    }
  }

  function toggleAllFileDiffs() {
    if (directoryDiffsAllCollapsed) {
      expandAllRevision += 1
    } else {
      collapseAllRevision += 1
    }
  }

  async function runCompareFromToolbar() {
    if (toolbarReloadPending || loading) {
      return
    }

    resolutionError = ''
    if (keepsStartedResolution()) return
    toolbarReloadPending = true
    const sessionId = activeDiffSessionId
    let focused = document.activeElement
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
    try {
      await runCompare()
    } finally {
      toolbarReloadPending = false
    }
    // `inert` took the focus from the editor, and after a failed reload it is still the same editor.
    await tick()
    if (isActiveScreen && sessionId === activeDiffSessionId && document.activeElement === document.body && focused instanceof HTMLElement) {
      focused.focus({ preventScroll: true })
    }
  }

  /** The loading screen stops only the mouse. Enter on a button would still change files. */
  function stopChangeWhileReloading(event: Event) {
    if (reloading && (event.target as Element).closest('.replace-preview, .diffly-hunk-actions')) event.stopPropagation()
  }

  async function handleConflictResolved() {
    canUndoResolution = true
    resolutionError = ''
    await refreshSession(selectedRelativePath)
  }

  async function undoLastResolution() {
    if (!activeDiffSessionId) return
    try {
      await workspaceConflictController.undo(activeDiffSessionId)
      canUndoResolution = false
      resolutionError = ''
      await refreshSession(selectedRelativePath)
    } catch (error) {
      resolutionError = error instanceof Error ? error.message : String(error)
    }
  }

  function toggleSidebarPanel(panel: 'diffStats' | 'systemMonitor') {
    activeSidebarPanel = activeSidebarPanel === panel ? null : panel
  }

  function isEditableTarget(target: EventTarget | null) {
    if (!(target instanceof HTMLElement)) {
      return false
    }

    const tagName = target.tagName.toLowerCase()
    return (
      tagName === 'input' ||
      tagName === 'textarea' ||
      tagName === 'select' ||
      target.isContentEditable
    )
  }

  function handleCompareKeydown(event: KeyboardEvent) {
    if (!isActiveScreen || event.defaultPrevented) return
    if (
      event.key === 'F5' &&
      !event.repeat &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      event.preventDefault()
      void runCompareFromToolbar()
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      comparisonSearch.update((state) => ({ ...state, open: true }))
      return
    }
    if (event.key === 'F3' && $comparisonSearch.open) {
      event.preventDefault()
      workspaceSearchController.next(event.shiftKey ? -1 : 1)
      const state = $comparisonSearch
      const match = state.results[state.selectedIndex]
      if (match) void navigateToSearchMatch(match)
      return
    }
    if (
      mode !== 'directory' ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      isEditableTarget(event.target)
    ) {
      return
    }

    if (event.key === 'F2') {
      event.preventDefault()
      toggleSidebarPanel('diffStats')
    }
  }

  async function navigateToSearchMatch(result: SearchResult) {
    let match = matchInEntries(result, directoryEntries)
    if (
      $documentWorkspace.mode === 'edit' && match.side === 'left' && match.target.kind === 'scratch' &&
      !$documentWorkspace.documents.get(workspaceDocumentId(match.target))?.dirty
    ) {
      // The editor would show a new copy of the old version in place of the file, whose unsaved text is then out of reach.
      if (!selectWorkspaceMode('review')) return
    }
    const editing = $documentWorkspace.mode === 'edit'
    if (!editing) {
      match = matchInDiffs(result, directoryEntries, gitScopeDirectoryEntries)
      const found = gitScopeDirectoryEntries.find((entry) => entry.diffEntryId === match.entryId)
      if (found?.diffEntryScope && found.diffEntryScope !== gitScope) {
        // Before the tab, which would go to the file that was open so far.
        void selectEntry(found)
        setGitScope(found.diffEntryScope)
      }
      await tick()
    }
    // The diff can show another version of the file, the editor opens exactly the one that was found.
    const exact = directoryEntries.find((candidate) => candidate.diffEntryId === match.entryId)
    const entry = exact ??
      (editing ? undefined : directoryEntries.find((candidate) => candidate.relativePath === match.path))
    if (entry && selectedRelativePath !== entry.relativePath) await selectEntry(entry)
    // The view must know the new tab and file first, or it goes to the start of the file.
    await tick()
    if (editing) {
      await workspaceDocumentController.open(match.target)
      // Another file was selected while this one was loading.
      if (entry && selectedRelativePath !== entry.relativePath) return
      workspaceDocumentController.focusMatch(
        match.target,
        match.lineNumber,
        match.startColumn,
        match.endColumn,
      )
    } else if (exact || mode === 'file') {
      window.dispatchEvent(new CustomEvent('diffly:scroll-to-diff-line', {
        detail: { entryId: match.entryId, side: match.side === 'left' ? 'deletions' : 'additions', lineNumber: match.lineNumber },
      }))
    }
  }

  async function navigateToReviewThread(side: 'deletions' | 'additions', lineNumber: number) {
    window.dispatchEvent(new CustomEvent('diffly:scroll-to-diff-line', {
      detail: { entryId: selectedEntryId, side, lineNumber },
    }))
  }

  async function loadReviewThreadCounts(sessionId: string) {
    const generation = ++reviewThreadCountsGeneration
    try {
      const counts = await listReviewThreadCounts(sessionId)
      if (generation !== reviewThreadCountsGeneration || activeDiffSessionId !== sessionId) return
      reviewThreadCounts = counts
      reviewThreadCountsRevision += 1
    } catch {
      if (generation === reviewThreadCountsGeneration) reviewThreadCounts = {}
    }
  }

  function handleReviewCountsChanged(event: Event) {
    const detail = (event as CustomEvent<{ sessionId?: string }>).detail
    if (detail?.sessionId && detail.sessionId === activeDiffSessionId) {
      void loadReviewThreadCounts(detail.sessionId)
    }
  }

  function handlePartialChange(event: Event) {
    const sessionId = (event as CustomEvent<{ sessionId: string }>).detail.sessionId
    allowUndo(sessionId)
  }

  function allowUndo(sessionId: string) {
    if (sessionId !== activeDiffSessionId) return
    undoReviewSession = sessionId
    undoReviewError = ''
  }

  async function undoReviewChange() {
    if (!undoReviewSession || undoReviewBusy) return
    undoReviewBusy = true
    undoReviewError = ''
    try {
      await undoWorkspaceOperation(undoReviewSession)
      undoReviewSession = ''
      // The undone change can be in another file than the selected one.
      await refreshSession()
    } catch (error) {
      undoReviewError = error instanceof Error ? error.message : 'Unable to undo change.'
    } finally { undoReviewBusy = false }
  }

  function handleCompareWheel(event: WheelEvent) {
    const step = resolveCodeZoomStep(event, codeZoomGesture)
    if (step === null) return
    // Also blocks Chromium page zoom while the gesture is over a code panel.
    event.preventDefault()
    if (step !== 0) onSetCodeFontSize(appearanceSettings.codeFontSize + step)
  }

  // The highlighted half and the side that receives the drop come from the same rect.
  function updateCompareDropTarget(event: DragEvent) {
    // Split the diff area, not the whole layout with sidebar and side panels.
    const layout = event.currentTarget as HTMLElement
    const diffArea =
      layout.querySelector<HTMLElement>('.compare-viewer, .workspace-editor, .merge-conflict-viewer') ?? layout
    const rect = diffArea.getBoundingClientRect()
    const half = rect.width / 2
    compareDropSide = event.clientX < rect.left + half ? 'left' : 'right'
    compareDropOverlay = {
      left: compareDropSide === 'left' ? rect.left : rect.left + half,
      top: rect.top,
      width: half,
      height: rect.height,
    }
  }

  function clearCompareDropTarget() {
    compareDropSide = null
    compareDropOverlay = null
  }

  function handleCompareDrop(paths: string[], event: DragEvent) {
    updateCompareDropTarget(event)
    const side = compareDropSide ?? 'left'
    clearCompareDropTarget()
    void onDropPaths(side, paths)
  }

  onMount(() => {
    window.addEventListener('diffly:partial-change-applied', handlePartialChange)
    window.addEventListener('diffly:review-changed', handleReviewCountsChanged)
    return () => {
      window.removeEventListener('diffly:review-changed', handleReviewCountsChanged)
      window.removeEventListener('diffly:partial-change-applied', handlePartialChange)
    }
  })
</script>

<svelte:window on:keydown={handleCompareKeydown} />

<main
  class="screen compare-screen"
  style:--compare-sidebar-width={mode === 'directory' ? `${compareSidebarWidth}px` : undefined}
>
  <AppTopBar context="Compare">
    {#snippet status()}
      <UpdateIndicator
        visible={showUpdateIndicator}
        title={updateIndicatorTitle}
        status={updateIndicatorState.status}
        onOpen={openUpdateSettings}
      />
    {/snippet}

    {#snippet leading()}
      {#if showGitScopeTabs}
        <GitScopeTabs
          scope={gitScope}
          counts={gitScopeCounts}
          onSelect={setGitScope}
          disabled={loading}
        />
      {/if}
    {/snippet}

    {#snippet actions()}
    <div class="compare-actions">
      <div class="compare-action-group display-actions">
        <button
          aria-label={viewMode === 'sideBySide' ? 'Switch to unified view' : 'Switch to split view'}
          aria-pressed={viewMode === 'unified'}
          class="secondary toolbar-button icon-button view-mode-button"
          disabled={!textDiffActive || ($documentWorkspace.mode === 'edit' && editSurface === 'file')}
          title={viewMode === 'sideBySide' ? 'Split view — click for unified' : 'Unified view — click for split'}
          type="button"
          on:click={toggleViewMode}
        >
          {#if viewMode === 'sideBySide'}
            <svg aria-hidden="true" class="view-mode-icon" viewBox="0 0 16 16">
              <rect x="2.5" y="3" width="4.2" height="10" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3" />
              <rect x="9.3" y="3" width="4.2" height="10" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3" />
            </svg>
          {:else}
            <svg aria-hidden="true" class="view-mode-icon" viewBox="0 0 16 16">
              <rect x="2.5" y="3" width="11" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3" />
              <path d="M4.8 5.5h6.4M4.8 8h6.4M4.8 10.5h4.2" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.3" />
            </svg>
          {/if}
        </button>

        <div class="workspace-mode-switcher" aria-label="Workspace mode">
          <button
            class:active={$documentWorkspace.mode === 'edit'}
            aria-pressed={$documentWorkspace.mode === 'edit'}
            class="secondary toolbar-button"
            type="button"
            disabled={!activeDiffSessionId || !canEditSelected}
            on:click={() => selectWorkspaceMode($documentWorkspace.mode === 'edit' ? 'review' : 'edit')}
          >Edit</button>
          {#if selectedEntry?.diffEntryStatus === 'conflicted' || $documentWorkspace.mode === 'resolve'}
          <button
            class:active={$documentWorkspace.mode === 'resolve'}
            aria-pressed={$documentWorkspace.mode === 'resolve'}
            class="secondary toolbar-button"
            type="button"
            disabled={selectedEntry?.diffEntryStatus !== 'conflicted'}
            on:click={() => selectWorkspaceMode('resolve')}
          >Resolve</button>
          {/if}
        </div>

        {#if $documentWorkspace.mode === 'edit' && activeDiffSource?.kind === 'local'}
          <select class="edit-side-select" aria-label="File to edit" bind:value={editSide}>
            <option value="right">Right file</option>
            <option value="left">Left file</option>
          </select>
        {/if}

        {#if mode === 'directory' && $documentWorkspace.mode === 'review'}
          <button
            aria-label={directoryDiffsAllCollapsed ? 'Expand all file diffs' : 'Collapse all file diffs'}
            class="secondary toolbar-button icon-button collapse-all-button"
            disabled={directoryEntries.length === 0}
            title={directoryDiffsAllCollapsed ? 'Expand all file diffs' : 'Collapse all file diffs'}
            type="button"
            on:click={toggleAllFileDiffs}
          >
            <ToolbarSvgIcon
              src={directoryDiffsAllCollapsed ? expandAllIconUrl : collapseAllIconUrl}
              className="collapse-all-icon"
            />
          </button>
        {/if}
      </div>

      {#if srcActions.openExternal}
        <div class="compare-action-group external-actions">
          <button
            class="secondary toolbar-button"
            aria-label={srcActions.openExternal.ariaLabel}
            title={srcActions.openExternal.ariaLabel}
            type="button"
            on:click={() => srcActions.openExternal && openExternalUrl(srcActions.openExternal.url)}
          >
            {srcActions.openExternal.label}
          </button>
        </div>
      {/if}

      <div class="compare-action-group utility-actions">
        <button class="secondary toolbar-button" type="button" aria-pressed={reviewPanelOpen} disabled={!activeDiffSessionId || !selectedEntryId}
          title="Comments and change actions"
          on:click={() => { if (!selectWorkspaceMode('review')) return; workspaceSearchController.close(); reviewPanelOpen = !reviewPanelOpen }}>Review</button>
        {#if reviewPanelOpen}
          <button class="secondary toolbar-button" type="button" aria-pressed={reviewDetailsOpen} on:click={() => reviewDetailsOpen = !reviewDetailsOpen}>Comments</button>
        {/if}
        {#if reviewPanelOpen || $comparisonSearch.open}
          {#if undoReviewSession}
            <button class="secondary toolbar-button" type="button" disabled={undoReviewBusy || reloading} on:click={undoReviewChange}>Undo last change</button>
          {/if}
          {#if undoReviewError}<span role="alert">{undoReviewError}</span>{/if}
        {/if}
        {#if reviewPanelOpen}
          <span class="toolbar-review-hint">Click + beside a line to comment</span>
        {/if}
        <button
          class:active={$comparisonSearch.open}
          aria-pressed={$comparisonSearch.open}
          class="secondary toolbar-button"
          type="button"
          disabled={!activeDiffSessionId}
          on:click={() => { reviewPanelOpen = false; comparisonSearch.update((state) => ({ ...state, open: !state.open })) }}
        >Search</button>
        {#if srcActions.showSwap}
          <button
            class="secondary toolbar-button icon-button swap-button"
            aria-label="Switch left and right sides"
            disabled={loading || pickerLoading}
            title="Switch left and right sides"
            type="button"
            on:click={swapComparedSides}
          >
            <svg aria-hidden="true" class="swap-icon" viewBox="0 0 16 16">
              <path d="M2.5 5h6.6" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.6" />
              <path d="m8.9 2.4 2.6 2.6-2.6 2.6" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6" />
              <path d="M13.5 11H6.9" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.6" />
              <path d="m7.1 8.4-2.6 2.6 2.6 2.6" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.6" />
            </svg>
          </button>
        {/if}

        <button
          aria-label={compareNeedsRefresh ? 'Reload to apply comparison rule changes' : 'Reload compare'}
          aria-busy={loading || toolbarReloadPending}
          class:compare-action-busy={loading || toolbarReloadPending}
          class:pending-refresh={compareNeedsRefresh}
          class="secondary toolbar-button icon-button refresh-button"
          title={compareNeedsRefresh ? 'Reload to apply comparison rule changes (F5)' : 'Reload compare (F5)'}
          type="button"
          disabled={loading || toolbarReloadPending}
          on:click={runCompareFromToolbar}
        >
          <span class="refresh-icon-slot" aria-hidden="true">
            {#if loading || toolbarReloadPending}
              <span class="refresh-spinner visible"></span>
            {:else}
              <ToolbarSvgIcon src={reloadIconUrl} className="refresh-icon" />
            {/if}
          </span>
        </button>
      </div>

      <div class="compare-action-group global-actions">
        {#if $dirtyDocumentCount > 1 || ($dirtyDocumentCount > 0 && $documentWorkspace.mode !== 'edit')}
        <button
          class="secondary toolbar-button"
          type="button"
          on:click={saveAllDocuments}
        >Save All ({$dirtyDocumentCount})</button>
        {/if}
        <button
          class="secondary toolbar-button icon-button settings-button"
          aria-label="Settings"
          title="Settings"
          type="button"
          on:click={() => openSettings('compare')}
        >
          <ToolbarSvgIcon src={settingsIconUrl} className="settings-icon" />
        </button>
        <button
          class="secondary toolbar-button icon-button toolbar-back-button"
          aria-label="Back"
          title="Back"
          type="button"
          on:click={() => { if (!keepsStartedResolution()) goToSetup() }}
        >
          <ToolbarSvgIcon src={backIconUrl} className="back-icon" />
        </button>
      </div>
    </div>
    {/snippet}
  </AppTopBar>

  {#if errorMessage || saveAllError || resolutionError}
    <p class="error-banner" role={saveAllError ? 'alert' : undefined}>{[errorMessage, saveAllError, resolutionError].filter(Boolean).join(' ')}</p>
  {/if}

  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <section
    class:resizing-sidebar={compareSidebarResizeActive}
    class:single-pane={mode === 'file'}
    class:search-panel-open={$comparisonSearch.open && Boolean(activeDiffSessionId)}
    class:review-panel-open={showHunkReviewPanel}
    class:inline-review-active={reviewPanelOpen}
    class="compare-layout"
    inert={compareLoadingState.active && $documentWorkspace.mode === 'edit'}
    on:wheel|nonpassive={handleCompareWheel}
    on:click|capture={stopChangeWhileReloading}
    style:--compare-sidebar-width={mode === 'directory' ? `${compareSidebarWidth}px` : undefined}
    use:fileDropZone={{
      onHover: updateCompareDropTarget,
      onLeave: clearCompareDropTarget,
      onDrop: handleCompareDrop,
    }}
  >
    {#if mode === 'directory'}
      <CompareDirectorySidebar
        {loading}
        directoryEntries={sidebarDirectoryEntries}
        entriesRevision={sidebarEntriesRevision}
        {selectedRelativePath}
        {treeSettings}
        {appearanceSettings}
        {resolvedThemeMode}
        {selectEntry}
        contextMenuSource={activeDiffSource}
        {PierreDirectoryTreeComponent}
        {diffStats}
        {systemMonitor}
        activePanel={activeSidebarPanel}
        onSetActivePanel={toggleSidebarPanel}
      />
      <button
        aria-label="Resize file list panel"
        class="compare-sidebar-resizer"
        type="button"
        on:dblclick={resetCompareSidebarWidth}
        on:pointerdown={startCompareSidebarResize}
      ></button>
    {/if}

    {#if $documentWorkspace.mode === 'edit' && editorOpenError}
      <section class="compare-viewer"><p class="error-banner" role="alert">{editorOpenError}</p></section>
    {:else if $documentWorkspace.mode === 'edit' && $activeWorkspaceDocument && WorkspaceEditorComponent}
      <svelte:component
        this={WorkspaceEditorComponent}
        state={$activeWorkspaceDocument}
        opening={$documentWorkspace.loading}
        {isActiveScreen}
        comparison={JSON.stringify(activeDiffSource)}
        onSurfaceChange={(surface) => editSurface = surface}
        onSettled={(documentKey) => settledDocumentKey = documentKey}
        {appearanceSettings}
        {resolvedThemeMode}
        {viewMode}
        reviewSessionId={activeDiffSessionId ?? ''}
        reviewEntryId={selectedEntryId ?? ''}
        onSaved={() => refreshSession(selectedRelativePath)}
      />
    {:else if $documentWorkspace.mode === 'edit'}
      <section class="compare-viewer"><div class="compare-viewer-state">Opening editable diff…</div></section>
    {:else if $documentWorkspace.mode === 'resolve' && activeDiffSessionId && (selectedConflictId || conflictStarted)}
      {#if MergeConflictViewerComponent}
        <svelte:component
          this={MergeConflictViewerComponent}
          sessionId={activeDiffSessionId}
          entryId={selectedConflictId}
          selectedPath={selectedRelativePath}
          {appearanceSettings}
          {resolvedThemeMode}
          onResolved={handleConflictResolved}
          onLateError={(message) => resolutionError = message}
        />
      {:else}
        <section class="compare-viewer"><div class="compare-viewer-state">Opening conflict view…</div></section>
      {/if}
    {:else if $documentWorkspace.mode === 'resolve'}
      <section class="compare-viewer">
        <div class="compare-viewer-state">
          <p>Select a conflicted file to resolve.</p>
          {#if canUndoResolution}<button type="button" on:click={undoLastResolution}>Undo last resolution</button>{/if}
        </div>
      </section>
    {:else if CompareViewerComponent}
      <svelte:component
        this={CompareViewerComponent}
        {mode}
        {activeDiff}
        {detailLoader}
        {emptyMessage}
        {directoryEntries}
        {selectedRelativePath}
        scrollTargetRevision={directoryScrollTargetRevision}
        {loading}
        {viewerSettings}
        {appearanceSettings}
        {resolvedThemeMode}
        {viewMode}
        revision={compareRevision}
        {invalidatedEntryPath}
        {invalidatedEntryRevision}
        {leftPath}
        {rightPath}
        compareOptions={activeCompareOptions}
        transitionActive={compareSurfaceTransitioning}
        {onDiffStatsChange}
        calculateAllStats={activeSidebarPanel === 'diffStats'}
        {onSystemMonitorChange}
        resolveEntryBases={getDetailBasesForPath}
        reviewModeEnabled={$reviewModeEnabled}
        {reviewSourceKind}
        reviewSessionId={activeDiffSessionId}
        reviewEntryId={selectedEntryId ?? 'file'}
        onReviewRefresh={() => refreshSession()}
        {collapseAllRevision}
        {expandAllRevision}
        onDirectoryCollapseStateChange={(allCollapsed) => {
          directoryDiffsAllCollapsed = allCollapsed
        }}
      />
    {:else}
      <section class="compare-viewer">
        <div class="compare-viewer-state">
          <span class="refresh-spinner visible"></span>
          <p>Opening compare view...</p>
        </div>
      </section>
    {/if}

    {#if $comparisonSearch.open && activeDiffSessionId}
      <SearchPanel
        sessionId={activeDiffSessionId}
        onNavigate={navigateToSearchMatch}
        onReplaced={(sessionId) => { allowUndo(sessionId); return refreshSession() }}
      />
    {/if}
    {#if showHunkReviewPanel && activeDiffSessionId && selectedEntryId}
      <ReviewWorkspacePanel
        sessionId={activeDiffSessionId}
        entryId={selectedEntryId}
        entryPath={selectedRelativePath || activeDiff?.rightLabel || activeDiff?.leftLabel || ''}
        hunkEntryId={hunkEntryId ?? selectedEntryId}
        sourceKind={hunkReviewSourceKind}
        onNavigateThread={navigateToReviewThread}
      />
    {/if}
  </section>

  <CompareLoadingOverlay state={compareLoadingState} />

  {#if compareDropOverlay}
    <div
      class="compare-drop-overlay"
      style:left="{compareDropOverlay.left}px"
      style:top="{compareDropOverlay.top}px"
      style:width="{compareDropOverlay.width}px"
      style:height="{compareDropOverlay.height}px"
    ></div>
  {/if}
</main>

<style>
  .compare-drop-overlay {
    position: fixed;
    box-sizing: border-box;
    border: 2px dashed var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    pointer-events: none;
    z-index: 40;
  }
</style>

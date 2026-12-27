<script module lang="ts">
  /** The last search hit that was shown. A file that is opened again later must not go back to its older one. */
  const shownHit = { focusRevision: 0 }
</script>

<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte'
  import { File, FileDiff, VirtualizedFileDiff, getFiletypeFromFileName, preloadHighlighter, type EditorState, type FileContents } from '@pierre/diffs'
  import type { Editor } from '@pierre/diffs/edit'
  import { openDiffEntry } from '../api'
  import { createLargeEditorDiff, editableRow, isLargeEdit } from '../compare/large-file-view'
  import type { AppearanceSettings } from '../theme'
  import { buildPierreDiffUnsafeCss, resolvePierreDiffTheme } from '../theme/pierre'
  import { workspaceDocumentController } from './document-controller'
  import { editorBaseline } from './editor-baseline'
  import { EditableFile } from './editable-file'
  import { createEditorColors } from './editor-colors'
  import type { WorkspaceDocumentState } from './document-store'
  import { movedPosition } from './moved-position'

  export let state: WorkspaceDocumentState
  export let appearanceSettings: AppearanceSettings
  export let resolvedThemeMode: 'light' | 'dark'
  export let viewMode: 'sideBySide' | 'unified' = 'sideBySide'
  export let onSaved: () => Promise<void> | void = () => {}
  /** What is compared. Other repositories can have a file with the same path. */
  export let comparison = ''
  export let reviewSessionId = ''
  export let reviewEntryId = ''
  export let opening = false
  /** Not while the settings or a dialog are open above the editor. */
  export let isActiveScreen = true
  export let onSurfaceChange: (surface: 'diff' | 'file') => void = () => {}
  /** Called with the key of the shown document, once it can be edited or its error is visible. */
  export let onSettled: (documentKey: string) => void = () => {}

  let host: HTMLDivElement
  let editor: Editor<undefined> | null = null
  /** Set when the file was drawn under the settings or a dialog. */
  let focusLater: (() => void) | null = null
  let disposeFileView: (() => void) | null = null
  let detach: (() => void) | null = null
  const colors = createEditorColors()
  let surface: 'diff' | 'file' = 'diff'
  $: onSurfaceChange(surface)
  let baseline: FileContents | null = null
  // Only changes when a comparison loads: a new language would drop the undo history.
  let languageMissing = false
  // After this the file opens as plain text. Even the largest language takes less than half
  // a second on a CPU slowed down 20 times, so only one that hangs gets here.
  const HIGHLIGHTER_WAIT_MS = 5000
  let renderedDocumentId = ''
  let renderedFile = ''
  let loading = true
  let error = ''
  let ready = false
  let generation = 0
  let readyFrame: number | null = null
  let requestedDocument = ''
  let renderedKey = ''
  let historyRevision = 0
  let handledFocusRevision = -1
  interface Place {
    caret: { text: string; selections: EditorState['selections'] }
    /** The first line in the view and how far it is from the top. */
    view: { text: string; scrollLeft: number; scrollTop: number; line: number; offset?: number }
  }
  /** Where the user was in the shown document before it was drawn again. */
  let place: Place | null = null
  /** How that drawing left the editor. Until the user goes on from there, `place` counts for the next one too. */
  let settled: { text: string; selections: string; scrollTop: number } | null = null

  $: canUndo = ready && Boolean(editor?.canUndo) && historyRevision >= 0
  $: canRedo = ready && Boolean(editor?.canRedo) && historyRevision >= 0
  // A reload opens the same file in a new session.
  $: fileKey = JSON.stringify({ comparison, ...state.document.target, sessionId: '', sourceSessionId: '' })
  $: documentKey = `${state.id}:${reviewSessionId}:${reviewEntryId}`
  $: if (editor && requestedDocument !== documentKey) {
    requestedDocument = documentKey
    void loadComparison()
  }
  $: renderKey = `${documentKey}:${state.renderRevision}:${surface}:${viewMode}:${resolvedThemeMode}:${JSON.stringify(appearanceSettings)}`
  $: if (editor && baseline && !loading && renderKey !== renderedKey) renderDocument(renderKey)
  $: if (isActiveScreen && focusLater) {
    // Not before the dialog is gone, which keeps the focus.
    void tick().then(focusLater)
    focusLater = null
  }
  $: if (ready || error) onSettled(documentKey)
  $: if (ready && editor && handledFocusRevision !== state.focusRevision) {
    handledFocusRevision = shownHit.focusRevision = state.focusRevision
    editor.setState({ selections: state.selections })
    const selection = state.selections[0]
    if (selection) editor.focus({ lineNumber: selection.start.line + 1, character: selection.start.character })
  }

  onMount(() => {
    let cancelled = false
    void loadHighlighter()
    void import('@pierre/diffs/edit').then(({ Editor }) => {
      if (cancelled) return
      editor = new Editor({
        persistState: true, historyMaxEntries: 500, matchBrackets: true,
        autoSurround: 'default', enabledSelectionAction: false,
        clipboard: {
          readText: async () => {
            // Changes when another file is requested and when it is shown.
            const view = () => `${generation}:${renderedDocumentId}`
            const startedIn = view()
            const text = await window.diffly.clipboard.readText()
            // The editor pastes into the file that it shows by then, unless this never ends.
            return view() === startedIn ? text : new Promise<string>(() => {})
          },
        },
        onChange: file => {
          if (!editor) return
          const current = editor.getState()
          // Not state.id: the previous file stays in the view while the next one loads.
          workspaceDocumentController.updateContents(renderedDocumentId, file.contents, {
            selections: current.selections, scrollTop: current.view?.scrollTop,
          })
          historyRevision += 1
        },
      })
      // When the width changes, the library focuses its text again, and the browser would scroll to the start of it.
      const { focus } = editor
      editor.focus = (options) => focus.call(editor, options?.lineNumber === undefined ? { ...options, preventScroll: true } : options)
    }).catch(cause => { error = message(cause); loading = false })
    return () => { cancelled = true }
  })

  onDestroy(() => {
    generation += 1
    if (readyFrame !== null) cancelAnimationFrame(readyFrame)
    colors.dispose()
    detach?.()
    editor?.cleanUp()
    disposeFileView?.()
    editor = null
  })

  function message(cause: unknown) {
    return cause instanceof Error ? cause.message : String(cause)
  }

  function documentLanguage() {
    return languageMissing ? 'text' : getFiletypeFromFileName(state.document.name)
  }

  // Loaded before the first render, because the library colors the whole file again for
  // every render that had to wait for the language or the themes.
  async function loadHighlighter() {
    const { light, dark } = resolvePierreDiffTheme(appearanceSettings)
    let languageLoaded = false
    const language = preloadHighlighter({ langs: [getFiletypeFromFileName(state.document.name)], themes: [] })
      .then(() => { languageLoaded = true }, cause => console.error(cause))
    const themes = preloadHighlighter({ langs: [], themes: [dark, light] }).catch(() => undefined)
    let timer = 0
    await Promise.race([
      Promise.all([language, themes]),
      new Promise(resolve => { timer = window.setTimeout(resolve, HIGHLIGHTER_WAIT_MS) }),
    ])
    window.clearTimeout(timer)
    return languageLoaded
  }

  async function loadComparison() {
    const request = ++generation
    loading = true
    ready = false
    error = ''
    baseline = null
    // Also when the shown file comes back before another one was rendered.
    renderedKey = ''
    try {
      const [diff, languageLoaded] = await Promise.all([
        openDiffEntry(reviewSessionId, reviewEntryId, { ignoreCase: false, ignoreWhitespace: false }),
        loadHighlighter(),
      ])
      if (request !== generation) return
      languageMissing = !languageLoaded
      if (!diff.text) throw new Error('This comparison cannot be edited as text.')
      const editingLeft = state.document.target.kind === 'local' && state.document.target.side === 'left'
      baseline = {
        name: editingLeft ? diff.rightLabel : diff.leftLabel,
        contents: editingLeft
          ? diff.text.rightText
          : editorBaseline(diff.text, state.document.contents, state.document.target.kind === 'gitWorktree'),
        cacheKey: `${state.id}:comparison:${request}`,
        lang: documentLanguage(),
      }
    } catch (cause) {
      if (request === generation) {
        error = message(cause)
        // The previous file is still shown, and text typed there belongs to another document.
        removeView()
      }
    } finally {
      if (request === generation) loading = false
    }
  }

  function removeView() {
    colors.cancel()
    detach?.()
    disposeFileView?.()
    detach = disposeFileView = null
    renderedKey = ''
  }

  function renderDocument(key: string) {
    if (!host || !editor || !baseline) return
    if (readyFrame !== null) cancelAnimationFrame(readyFrame)
    if (renderedFile !== fileKey || state.focusRevision > shownHit.focusRevision) place = null
    else if (editor.getState().selections?.length) place = readPlace(editor)
    settled = null
    focusLater = null
    ready = false
    removeView()
    const file: FileContents = {
      name: state.document.name, contents: state.contents,
      cacheKey: `${state.document.cacheKey}:${state.renderRevision}`, lang: documentLanguage(),
    }
    const options = {
      theme: resolvePierreDiffTheme(appearanceSettings), themeType: resolvedThemeMode,
      overflow: 'scroll' as const, unsafeCSS: buildPierreDiffUnsafeCss(appearanceSettings),
      // The editor needs colors made with it, and would color everything again.
      useTokenTransformer: true,
    }
    const diffOptions = {
      ...options, diffStyle: viewMode === 'unified' ? 'unified' as const : 'split' as const, expandUnchanged: true,
    }
    let fileView: File | FileDiff
    if (surface === 'diff' && isLargeEdit(file.contents, baseline.contents)) {
      const largeDiff = createLargeEditorDiff(
        host, baseline, file, diffOptions, appearanceSettings.codeFontSize + 5, editor, colors.attach,
      )
      fileView = largeDiff.fileDiff
      disposeFileView = largeDiff.dispose
    } else if (surface === 'diff') {
      const view = new FileDiff(diffOptions)
      colors.attach(view)
      view.render({ oldFile: baseline, newFile: file, containerWrapper: host })
      fileView = view
      disposeFileView = () => view.cleanUp()
    } else {
      const view = new EditableFile(options)
      view.render({ file, containerWrapper: host })
      fileView = view
      disposeFileView = () => view.cleanUp()
    }
    renderedDocumentId = state.id
    renderedFile = fileKey
    detach = editor.edit(fileView)
    renderedKey = key
    let moved: ReturnType<typeof movePlace> | null = null
    let openedByHit = false
    const request = generation
    const started = performance.now()
    const restore = () => {
      readyFrame = null
      if (request !== generation || !editor || !host.isConnected) return
      if (!editor.getFile()) {
        if (performance.now() - started < 10000) readyFrame = requestAnimationFrame(restore)
        else error = 'The editor could not initialize. Try opening the file again.'
        return
      }
      // A search hit that was opened meanwhile counts more.
      if (state.focusRevision !== focusRevision) place = null
      if (place) {
        const { selections, line } = moved = movePlace(place)
        const { offset, scrollLeft } = place.view
        const top = rowTop(line) ?? (fileView instanceof VirtualizedFileDiff ? fileView.getLinePosition(line + 1)?.top : undefined)
        editor.setState({ selections, view: { scrollLeft, scrollTop: top === undefined || offset === undefined ? place.view.scrollTop : top - offset } })
      } else editor.setState({ selections: state.selections, view: { scrollLeft: 0, scrollTop: state.scrollTop } })
      openedByHit = state.focusRevision > shownHit.focusRevision
      handledFocusRevision = state.focusRevision
      if (openedByHit) shownHit.focusRevision = state.focusRevision
      ready = true
      historyRevision += 1
      if (place) {
        settled = { text: editor.getText(), selections: JSON.stringify(editor.getState().selections), scrollTop: host.scrollTop }
        // At once, or letters typed until the rows are there would get lost.
        takeFocus(editor)
      }
      focusFirstVisibleLine()
    }
    // A large file renders the rows at the restored scroll position a frame later.
    const focusRevision = state.focusRevision
    const focusFirstVisibleLine = (framesLeft = 10) => {
      readyFrame = null
      if (request !== generation || !editor || !host.isConnected) return
      // A search hit that was opened meanwhile has already set the focus.
      if (framesLeft < 10 && state.focusRevision !== focusRevision) return
      // The loading screen blocks the focus, also when the file changes during a reload.
      const blocked = Boolean(host.closest('[inert]'))
      if (blocked || (framesLeft > 0 && !visibleRow('[data-line]'))) {
        readyFrame = requestAnimationFrame(() => focusFirstVisibleLine(blocked ? framesLeft : framesLeft - 1))
        return
      }
      if (!isActiveScreen) {
        focusLater = focusFirstVisibleLine
        return
      }
      if (place) {
        // Until its rows are drawn, a large file only knows about where they will be. The user can have gone on meanwhile.
        const top = rowTop(moved!.line)
        if (settled && host.scrollTop === settled.scrollTop && top !== undefined && place.view.offset !== undefined) {
          host.scrollTop = top - place.view.offset
          settled.scrollTop = host.scrollTop
        }
        takeFocus(editor)
      } else if (openedByHit && state.selections[0]) {
        const { line, character } = state.selections[0].start
        editor.focus({ lineNumber: line + 1, character })
      } else if (!typesElsewhere()) editor.focus({ lineNumber: 'first-visible' })
    }
    if (place) void restoreAtOnce()
    else readyFrame = requestAnimationFrame(restore)

    // The editor has the new view some promises later. A frame can take long on a slow computer.
    async function restoreAtOnce() {
      for (let turn = 0; turn < 100 && !editor?.getFile(); turn += 1) await null
      if (renderedKey === key) restore()
    }
  }

  /** For example into the search while the file was loading or was drawn again. */
  function typesElsewhere() {
    let focused = document.activeElement
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
    return !isActiveScreen || Boolean(focused?.matches('input, textarea, select'))
  }

  /** The editor itself waits for the next frame. */
  function takeFocus(editor: Editor<undefined>) {
    if (typesElsewhere()) return
    editor.focus({ preventScroll: true })
    host.querySelector('diffs-container')?.shadowRoot?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true })
  }

  function visibleRow(rows: string) {
    const { top, bottom } = host.getBoundingClientRect()
    return Array.from(host.querySelector('diffs-container')?.shadowRoot?.querySelectorAll<HTMLElement>(rows) ?? []).find((row) => {
      const box = row.getBoundingClientRect()
      return box.bottom > top && box.top < bottom
    })
  }

  /** From the start of the scrolled content. */
  function rowTop(line: number) {
    const row = host.querySelector('diffs-container')?.shadowRoot?.querySelector(editableRow(line))
    return row ? row.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop : undefined
  }

  function movePlace({ caret, view }: Place) {
    const move = movedPosition(caret.text, state.contents)
    return {
      // Of a selection only the caret stays, or the next letter could replace text that is new in it.
      selections: caret.selections?.map(({ start, end, direction }) => {
        const position = move(direction === -1 ? start : end)
        return { start: position, end: position, direction: 0 as const }
      }),
      line: (view.text === caret.text ? move : movedPosition(view.text, state.contents))({ line: view.line, character: 0 }).line,
    }
  }

  /** Another program can empty the file before it writes the new text. Then only the text before that tells the place. */
  function readPlace(editor: Editor<undefined>): Place {
    const { selections, view } = editor.getState()
    const text = editor.getText()
    const before = settled?.text === text ? place : null
    // Right after a large file was scrolled far, no row is there yet.
    const row = visibleRow('[contenteditable="true"] [data-line]:not([data-line-type="change-deletion"])')
    return {
      caret: before && settled!.selections === JSON.stringify(selections) ? before.caret : { text, selections },
      view: before && Math.abs(settled!.scrollTop - host.scrollTop) < 2 ? before.view : {
        text, scrollLeft: view?.scrollLeft ?? 0, scrollTop: host.scrollTop,
        line: Number(row?.dataset.line ?? 1) - 1, offset: row && row.getBoundingClientRect().top - host.getBoundingClientRect().top,
      },
    }
  }

  async function save() {
    if (!ready || opening || state.saving) return
    error = ''
    try {
      if (state.document.target.kind === 'scratch') await workspaceDocumentController.saveAs(state.id)
      else {
        const result = await workspaceDocumentController.save(state.id)
        if (result?.ok) await onSaved()
      }
    } catch (cause) { error = message(cause) }
  }

  function reset() {
    if (!editor || !ready || opening || state.saving) return
    const lines = editor.getText().split('\n')
    editor.applyEdits([{
      range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines.at(-1)!.length } },
      newText: state.document.contents,
    }])
  }

  async function reloadExternal() {
    if (state.dirty && !window.confirm('Discard your unsaved edits and reload the version on disk?')) return
    try { await workspaceDocumentController.reloadExternal(state.id) }
    catch (cause) { error = message(cause) }
  }

  function keydown(event: KeyboardEvent) {
    if (event.defaultPrevented || !host?.offsetParent || opening) return
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault()
      event.stopPropagation()
      void save()
    }
  }
</script>

<svelte:window on:keydown={keydown} />
<section class="workspace-editor" aria-label={`Editing ${state.document.displayPath}`}>
  <header class="editor-toolbar">
    <div class="editor-view" role="group" aria-label="Editor view">
      <button class:active={surface === 'diff'} aria-pressed={surface === 'diff'} type="button" on:click={() => surface = 'diff'}>Diff</button>
      <button class:active={surface === 'file'} aria-pressed={surface === 'file'} type="button" on:click={() => surface = 'file'}>File</button>
    </div>
    <span class="editor-target">{state.document.target.kind === 'scratch' ? 'Draft copy · original is read-only' : state.document.target.kind === 'gitIndex' ? 'Editing index' : state.document.target.kind === 'local' && state.document.target.side === 'left' ? 'Editing left file' : 'Editing right file'}</span>
    <div class="editor-actions">
      <button type="button" disabled={!canUndo} title="Undo (Ctrl+Z)" on:click={() => { editor?.undo(); historyRevision += 1 }}>Undo</button>
      <button type="button" disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" on:click={() => { editor?.redo(); historyRevision += 1 }}>Redo</button>
      <button type="button" disabled={!ready || !state.dirty || state.saving} title="Restore saved contents (can be undone)" on:click={reset}>Reset</button>
      <button class="primary" type="button" disabled={!ready || !state.dirty || state.saving} title="Save (Ctrl+S)" on:click={save}>{state.saving ? 'Saving…' : state.document.target.kind === 'scratch' ? 'Save as…' : 'Save'}</button>
    </div>
  </header>
  {#if state.externalChanged}
    <div class="editor-notice" role="alert">
      <span>This file changed on disk. Your unsaved edits are preserved.</span>
      <button type="button" on:click={reloadExternal}>Reload from disk</button>
      <button type="button" on:click={() => workspaceDocumentController.saveAs(state.id)}>Save a copy…</button>
    </div>
  {/if}
  {#if error || state.error}<p class="editor-error" role="alert">{error || state.error}</p>{/if}
  <div class="workspace-editor-host" bind:this={host} aria-busy={loading}>
    {#if loading || opening}<div class="editor-loading">Opening editable diff…</div>{/if}
  </div>
  <footer class="editor-status">
    <span>{state.document.displayPath}</span>
    <span>{state.format.encoding.toUpperCase()} · {state.format.lineEnding.toUpperCase()}</span>
    <span>{state.dirty ? 'Unsaved changes' : 'Saved'}</span>
  </footer>
</section>

<style>
  .workspace-editor { display: flex; flex-direction: column; min-width: 0; min-height: 0; height: 100%; background: var(--editor-bg); }
  .editor-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; padding: 7px 10px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); }
  .editor-view, .editor-actions { display: flex; gap: 4px; align-items: center; }
  .editor-view button, .editor-actions button, .editor-notice button { min-height: 28px; padding: 3px 9px; font-size: 12px; }
  .editor-view button { border-color: transparent; background: transparent; color: var(--muted); }
  .editor-view button.active { background: var(--surface-alt); color: var(--text); }
  .editor-target { flex: 1; color: var(--muted); font-size: 12px; }
  .workspace-editor-host { flex: 1; min-height: 0; overflow: auto; position: relative; }
  .workspace-editor-host :global(> diffs-container) { min-height: 100%; }
  .editor-loading { position: absolute; inset: 0; display: grid; place-items: center; background: var(--editor-bg); color: var(--muted); }
  .editor-status { display: flex; align-items: center; gap: 12px; padding: 5px 10px; color: var(--muted); border-top: 1px solid var(--border-subtle); font-size: 11px; }
  .editor-status span:first-child { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .editor-error { margin: 0; padding: 8px 10px; color: var(--danger); }
  .editor-notice { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 8px 10px; background: var(--surface-alt); }
  .editor-notice span { flex: 1; }
</style>

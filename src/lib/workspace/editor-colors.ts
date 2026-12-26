import type { DiffsHighlighter, FileDiff, FileDiffMetadata, RenderDiffOptions, RenderDiffResult } from '@pierre/diffs'
import { WorkerPoolManager } from '@pierre/diffs/worker'
import DiffsWorker from '@pierre/diffs/worker/worker.js?worker'
import { shadowSelection, textOffset, textPosition } from '../compare/large-file-view'

// Ten times what a busy PC needs, so that a worker which gets here hangs.
const WORKER_WAIT_MS = 30_000
const WORKER_WAIT_PER_CHARACTER_MS = 0.2
// Up to here the window colors the file itself, so that it never shows without colors.
const SMALL_FILE_LINES = 200
const WARM_UP_LINES = 40
// The editor does not color longer lines either.
const MAX_LINE_LENGTH = 1000
// The browser reports the last change of a mouse selection up to two frames after the press.
const QUIET_FRAMES = 3

// A worker broke: from then on the window colors every file before it can be edited.
let workerFailed = false

type Code = RenderDiffResult['result']['code']
type Row = Code['additionLines'][number]
type Children = Extract<Row, { type: 'element' }>['children']

/** The private parts of the library's renderer that this file needs. */
interface HunksRenderer {
  renderDiffWithHighlighter(diff: FileDiffMetadata, highlighter: DiffsHighlighter, plain?: boolean): RenderDiffResult
  renderPartialHTML(children: unknown[]): string
  diffCache?: FileDiffMetadata
  renderCache?: { result?: RenderDiffResult['result'] }
}

interface FileDiffParts {
  hunksRenderer: HunksRenderer
  fileContainer?: HTMLElement
}

type SelectionEnds = Pick<Selection, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>

class WorkerTimeout extends Error {}

/**
 * Colors the diff in the editor or in the conflict view in a worker. The view shows the file
 * as plain text meanwhile, so that the window never waits for the colors.
 */
export function createEditorColors() {
  let stopWorker: (cause: unknown) => void = () => {}
  let current: FileDiff<undefined> | null = null
  // New rows would break a mouse selection or an input method.
  let pressed = false
  let composing = false
  let quietFrames = 0
  // The selection of the browser that was only put back into the new rows.
  let restored: SelectionEnds | null = null
  // What the conflict view knows of its file, by the text of the line.
  const knownColors = new Map<string, Children>()
  let knownFor = ''

  const listeners = new AbortController()
  const listen = <Type extends keyof WindowEventMap>(types: Type[], listener: (event: WindowEventMap[Type]) => void) => {
    for (const type of types) window.addEventListener(type, listener, { capture: true, signal: listeners.signal })
  }
  // A press that ends outside of the window is noticed with the next move of the mouse.
  listen(['pointerdown', 'pointermove', 'pointerup', 'pointercancel'], ({ buttons }) => {
    if (pressed !== buttons > 0) quietFrames = 0
    pressed = buttons > 0
  })
  listen(['compositionstart', 'compositionend'], ({ type }) => {
    composing = type === 'compositionstart'
    quietFrames = 0
  })
  listen(['blur'], ({ target }) => {
    // Every element that loses the focus ends up here, also in the middle of a press.
    if (target === window) pressed = composing = false
  })
  // The browser reports the caret that a key has moved a little later.
  listen(['keydown'], () => { quietFrames = 0 })
  listen(['selectionchange'], (event) => {
    // The editor must not take it over: its own can have several cursors or rows that are not shown.
    if (sameEnds(selectionEnds(current), restored)) event.stopImmediatePropagation()
    restored = null
  })

  async function untilQuiet(outdated: () => boolean) {
    quietFrames = 0
    while (quietFrames < QUIET_FRAMES && !outdated()) {
      await new Promise(requestAnimationFrame)
      if (!pressed && !composing) quietFrames += 1
    }
  }

  /** The worker ends with its answer: for a large file it would keep about 200 MB. */
  async function colorInWorker(diff: FileDiffMetadata, options: RenderDiffOptions) {
    let timer = 0
    const stopped = new Promise<never>((_, reject) => {
      stopWorker = reject
      const characters = [...diff.deletionLines, ...diff.additionLines].reduce((sum, line) => sum + line.length, 0)
      timer = window.setTimeout(
        () => reject(new WorkerTimeout('The worker for the syntax colors does not answer.')),
        WORKER_WAIT_MS + characters * WORKER_WAIT_PER_CHARACTER_MS,
      )
    })
    const manager = new WorkerPoolManager({
      poolSize: 1,
      totalASTLRUCacheSize: 1,
      workerFactory: () => {
        const worker = new DiffsWorker()
        worker.addEventListener('error', event => stopWorker(event.message))
        return worker
      },
    }, { ...options, langs: diff.lang ? [diff.lang] : [] })
    try {
      await Promise.race([manager.primeDiffHighlightCache(diff), stopped])
      const colored = manager.getDiffResultCache(diff)?.result
      if (!colored) throw new Error('The worker returned no syntax colors.')
      return colored
    } finally {
      window.clearTimeout(timer)
      manager.terminate()
    }
  }

  function rememberColors(diff: FileDiffMetadata, { deletionLines, additionLines }: Code) {
    const remember = (lines: string[], rows: Row[]) => rows.forEach((row, index) => {
      if (row.type === 'element') knownColors.set(lines[index]!, row.children)
    })
    remember(diff.deletionLines, deletionLines)
    remember(diff.additionLines, additionLines)
  }

  function reuseColors(diff: FileDiffMetadata, { result: { code }, options }: RenderDiffResult) {
    const key = JSON.stringify([diff.name, options.theme])
    if (key !== knownFor) knownColors.clear()
    knownFor = key
    const reuse = (lines: string[], rows: Row[]) => rows.map((row, index) => {
      const children = knownColors.get(lines[index]!)
      return children && row.type === 'element' ? { ...row, children } : row
    })
    code.deletionLines = reuse(diff.deletionLines, code.deletionLines)
    code.additionLines = reuse(diff.additionLines, code.additionLines)
  }

  /** Call before the view goes away. */
  function cancel() {
    current = null
    stopWorker(new Error('The view of the editor went away.'))
  }

  return {
    /**
     * Call before the first render. In the conflict view nobody types, but every click renders
     * the file again. The lines that already had their colors then keep them.
     */
    attach(fileDiff: FileDiff<undefined>, conflictView = false) {
      const { hunksRenderer: renderer } = fileDiff as unknown as FileDiffParts
      const render = renderer.renderDiffWithHighlighter
      const inWindow = workerFailed
      let last: RenderDiffResult | null = null
      current = fileDiff
      renderer.renderDiffWithHighlighter = (diff, highlighter, plain) => {
        // The library wants fresh colors after an edit, but this view goes away.
        if (current !== fileDiff) return last ?? render.call(renderer, { ...diff, lang: 'text' }, highlighter)
        stopWorker(new Error('The file was rendered again.'))
        const small = Math.max(diff.additionLines.length, diff.deletionLines.length) <= SMALL_FILE_LINES
        if (plain || small || inWindow) return (last = render.call(renderer, diff, highlighter, plain))
        // The editor changes `diff` while the user types.
        const snapshot = { ...structuredClone(diff), cacheKey: 'editor' }
        const shown = render.call(renderer, { ...diff, lang: 'text' }, highlighter)
        last = shown
        if (conflictView) reuseColors(diff, shown)
        const plainRows = new Map(shown.result.code.additionLines.map((row, index) => [row, index]))
        const outdated = () => current !== fileDiff || renderer.renderCache?.result !== shown.result
        if (!conflictView) warmUp(diff, shown.options, highlighter, outdated)
        // This file stays plain text: to color it now would freeze the window while the user types.
        if (workerFailed) return shown
        void colorInWorker(snapshot, shown.options).then(async (colored) => {
          await untilQuiet(outdated)
          if (outdated()) return
          if (conflictView) rememberColors(diff, colored.code)
          addColors(shown.result.code, colored.code, plainRows)
          if (paintColors(fileDiff, conflictView)) restored = selectionEnds(fileDiff)
        }).catch((cause) => {
          if (outdated()) return
          console.error(cause)
          // A slow file says nothing about the next one.
          if (!(cause instanceof WorkerTimeout)) workerFailed = true
        })
        return shown
      }
    },
    cancel,
    dispose() {
      cancel()
      listeners.abort()
    },
  }
}

/**
 * The editor colors typed text itself. Its first use of a language is slow, so that happens
 * here, line by line while the window has nothing to do.
 */
export function warmUp({ additionLines, lang }: FileDiffMetadata, { theme }: RenderDiffOptions, highlighter: DiffsHighlighter, outdated: () => boolean) {
  if (!lang) return
  const lines = additionLines.filter(line => line.trim() && line.length <= MAX_LINE_LENGTH).slice(0, WARM_UP_LINES)
  const next = (deadline: IdleDeadline) => {
    if (outdated()) return
    do highlighter.codeToTokensBase(lines.shift() ?? '', { lang, theme: typeof theme === 'string' ? theme : theme.dark })
    while (lines.length > 0 && deadline.timeRemaining() > 5)
    if (lines.length > 0) requestIdleCallback(next)
  }
  requestIdleCallback(next)
}

/** Typed text has made new rows, with colors of their own. `plainRows` knows the others, wherever they are now. */
export function addColors(shown: Code, colored: Code, plainRows: Map<Row, number>) {
  shown.deletionLines = colored.deletionLines
  shown.additionLines.forEach((row, index) => {
    const line = plainRows.get(row)
    if (line !== undefined) shown.additionLines[index] = colored.additionLines[line]!
  })
}

/**
 * Changes only what is inside the rows, so that the scroll position and the focus stay.
 * Returns whether it had to put the selection back.
 */
function paintColors(fileDiff: FileDiff<undefined>, conflictView: boolean) {
  const { fileContainer, hunksRenderer } = fileDiff as unknown as FileDiffParts
  const code = hunksRenderer.renderCache?.result?.code
  const diff = hunksRenderer.diffCache
  if (!fileContainer?.shadowRoot || !code || !diff) return false
  const editing = fileContainer.shadowRoot.activeElement?.matches('[contenteditable="true"]')
  const selection = shadowSelection(fileContainer)
  const positionOf = (node: Node | null | undefined, offset = 0) => {
    const row = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-line]')
    return node && row ? { row, character: textOffset(row, node, offset) } : null
  }
  const anchor = positionOf(selection?.anchorNode, selection?.anchorOffset)
  const focus = positionOf(selection?.focusNode, selection?.focusOffset)
  for (const row of fileContainer.shadowRoot.querySelectorAll<HTMLElement>('[data-content] > [data-line]')) {
    const deleted = isDeleted(row)
    const index = Number(row.dataset.line) - 1
    const text = (deleted ? diff.deletionLines : diff.additionLines)[index]
    // The row numbers are old when lines were just added. The library then draws all rows again itself.
    if (text?.replace(/[\r\n]+$/, '') !== row.textContent?.replace(/[\r\n]+$/, '')) continue
    const colored = (deleted ? code.deletionLines : code.additionLines)[index]
    if (colored?.type === 'element') row.innerHTML = hunksRenderer.renderPartialHTML(colored.children)
  }
  // Not `editor.focus()`: the editor would ignore a click or a key for the next two frames.
  // Without the focus it knows its selection itself, and to set it would take the focus.
  if (!selection || !anchor || !focus || !(conflictView || editing || isDeleted(anchor.row))) return false
  const active = document.activeElement
  const start = textPosition(anchor.row, anchor.character)
  const end = textPosition(focus.row, focus.character)
  selection.setBaseAndExtent(start.node, start.offset, end.node, end.offset)
  // The browser takes the focus away from a button for it.
  if (active instanceof HTMLElement && active !== document.activeElement) active.focus({ preventScroll: true })
  return true
}

function selectionEnds(fileDiff: FileDiff<undefined> | null): SelectionEnds | null {
  const container = (fileDiff as unknown as FileDiffParts | null)?.fileContainer
  const selection = container && shadowSelection(container)
  if (!selection) return null
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  return { anchorNode, anchorOffset, focusNode, focusOffset }
}

function sameEnds(one: SelectionEnds | null, other: SelectionEnds | null) {
  return Boolean(one && other) && one!.anchorNode === other!.anchorNode && one!.anchorOffset === other!.anchorOffset &&
    one!.focusNode === other!.focusNode && one!.focusOffset === other!.focusOffset
}

// The conflict view marks the lines of the current side in its own way.
const isDeleted = (row: HTMLElement) => row.dataset.lineType === 'change-deletion' ||
  row.dataset.mergeConflict === 'current' || row.closest('[data-deletions]') !== null

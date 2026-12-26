import {
  VirtualizedFileDiff,
  Virtualizer,
  parseDiffFromFile,
  type FileContents,
  type FileDiff,
  type FileDiffMetadata,
  type FileDiffOptions,
  type Position,
  type VirtualWindowSpecs,
} from '@pierre/diffs'
import type { Editor } from '@pierre/diffs/edit'
import type { WorkerPoolManager } from '@pierre/diffs/worker'

// Files with more lines than this only keep the rows around the viewport in
// the DOM. Smaller files render completely, which is fast enough.
export const LARGE_FILE_LINE_COUNT = 1000
// Lower for the editor, which lays out all drawn rows again for every letter. A window of usual
// height draws 150 to 200 rows, so that a shorter file would gain nothing.
export const LARGE_EDIT_LINE_COUNT = 200

// The editor can only draw a caret in rendered rows, and Page Down moves it by
// up to one window height.
const overscrollPx = () => Math.max(1000, window.innerHeight)
// How far a plain caret keeps its row rendered, so that scrolling and then
// Shift+clicking still selects everything in between.
const CARET_KEEP_DISTANCE_PX = 20_000
// In so many frames the editor has long drawn its caret after a jump.
const JUMP_FRAMES = 30
const TAB_SIZE = 2

export function isLargeFile(...texts: string[]) {
  return texts.some((text) => hasMoreLinesThan(text, LARGE_FILE_LINE_COUNT))
}

export function isLargeEdit(...texts: string[]) {
  return texts.some((text) => hasMoreLinesThan(text, LARGE_EDIT_LINE_COUNT))
}

function hasMoreLinesThan(text: string, limit: number) {
  let count = 1
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) {
    count += 1
    if (count > limit) {
      return true
    }
  }
  return false
}

/** Width in characters of the longest line that the diff shows, per side. */
export function longestShownLines(fileDiff: FileDiffMetadata, expandUnchanged: boolean) {
  if (expandUnchanged) {
    return {
      deletions: longestLine(fileDiff.deletionLines, 0, fileDiff.deletionLines.length),
      additions: longestLine(fileDiff.additionLines, 0, fileDiff.additionLines.length),
    }
  }
  let deletions = 0
  let additions = 0
  for (const hunk of fileDiff.hunks) {
    deletions = Math.max(deletions, longestLine(fileDiff.deletionLines, hunk.deletionLineIndex, hunk.deletionCount))
    additions = Math.max(additions, longestLine(fileDiff.additionLines, hunk.additionLineIndex, hunk.additionCount))
  }
  return { deletions, additions }
}

function longestLine(lines: string[], start: number, count: number) {
  let longest = 0
  for (let index = start; index < start + count; index += 1) {
    const line = (lines[index] ?? '').replace(/\r?\n$|\r$/, '')
    longest = Math.max(longest, visualWidth(line))
  }
  return longest
}

function visualWidth(text: string) {
  let width = 0
  for (let position = 0; position < text.length; position += 1) {
    width += text[position] === '\t' ? TAB_SIZE - (width % TAB_SIZE) : 1
  }
  return width
}

/**
 * Keeps the horizontal scroll range independent of which rows are rendered:
 * without it the columns would shrink and grow while scrolling vertically.
 * One line is enough because all lines share the column of the subgrid.
 */
export function buildLargeFileCss(fileDiff: FileDiffMetadata, expandUnchanged: boolean) {
  const { deletions, additions } = longestShownLines(fileDiff, expandUnchanged)
  return `
    [data-indicators='classic'] { --diffly-line-padding: 3ch; }
    ${minColumnWidthCss('[data-deletions]', deletions)}
    ${minColumnWidthCss('[data-additions]', additions)}
    ${minColumnWidthCss('[data-unified]', Math.max(deletions, additions))}
  `
}

function minColumnWidthCss(column: string, characters: number) {
  return `[data-overflow='scroll'] ${column} [data-content] > :nth-child(1 of [data-line]) {
      min-width: calc(${characters}ch + var(--diffly-line-padding, 2ch));
    }`
}

class RowKeepingVirtualizer extends Virtualizer {
  /** Pixels of the scroll container that stay rendered in addition to the viewport. */
  kept: VirtualWindowSpecs | null = null

  // Not done with a larger overscroll: once that covers the whole file, the
  // library renders nothing above the viewport anymore.
  override getWindowSpecs() {
    const view = this.getRoot() as HTMLElement
    const { overscrollSize } = this.config
    const { top, bottom } = super.getWindowSpecs()
    // The library cuts the overscroll off at the end of the file, and above in a file of a few
    // views. But it draws blocks of 50 rows around the center, and without the overscroll up
    // to half a block in the view can be missing: the last lines, or one that was just added.
    return {
      top: Math.min(top, Math.max(0, view.scrollTop - overscrollSize), this.kept?.top ?? top),
      bottom: Math.max(bottom, view.scrollTop + view.clientHeight + overscrollSize, this.kept?.bottom ?? bottom),
    }
  }
}

/** Makes `host`, the scroll container, render only what is near its viewport. */
function createWindow(host: HTMLElement) {
  const container = document.createElement('diffs-container')
  host.append(container)
  if (container.offsetHeight === 0) {
    // Until the first rows arrive, an empty container would make the virtualizer
    // hold on to its bottom edge and end up at the end of the file.
    container.style.minHeight = '1px'
  }
  host.style.overflowAnchor = 'none'
  const virtualizer = new RowKeepingVirtualizer({ overscrollSize: overscrollPx() })
  virtualizer.setup(host, container)
  return {
    container,
    virtualizer,
    dispose() {
      virtualizer.cleanUp()
      container.remove()
      host.style.overflowAnchor = ''
    },
  }
}

/** Corrects the rows that the library keeps for the edited file. Rendering all rows hides both faults. */
class EditedFileDiff extends VirtualizedFileDiff<undefined> {
  onLinesChange = () => {}
  private overwritten = new Map<number, { text?: string; row: unknown }>()
  private overwrittenOf = 0

  private editedRows() {
    const { renderCache } = this.hunksRenderer as unknown as {
      renderCache?: { diff: FileDiffMetadata; result?: { code: { additionLines: unknown[] } } }
    }
    return { lines: renderCache?.diff.additionLines ?? [], rows: renderCache?.result?.code.additionLines ?? [] }
  }

  override updateRenderCache(...change: Parameters<VirtualizedFileDiff<undefined>['updateRenderCache']>) {
    const { lines, rows } = this.editedRows()
    // There is an extra empty row behind the last line of the diff. When many lines are
    // inserted at once, the library reuses it for the line that now has its number.
    if (rows.length > lines.length) {
      rows.length = lines.length
    }
    this.overwritten = new Map([...change[0].keys()].map((line) => [line, { text: lines[line], row: rows[line] }]))
    this.overwrittenOf = lines.length
    super.updateRenderCache(...change)
    // The empty line after a final line break has no row. Text in it only adds one on this side,
    // and the library fails when it takes away rows of two sides that do not match.
    const [last, tokens] = [...change[0]].at(-1) ?? [0, []]
    const typed = tokens.map(([, , text]) => text).join('')
    if (typed && !this.overwritten.get(last)?.text && last >= this.overwrittenOf - 1 && !change[2]?.lineCountChangeInFlight) {
      const edited = [...lines.slice(0, last), typed]
      this.applyDocumentChange({
        lineCount: edited.length,
        getLineText: (line, includeLineBreak) => includeLineBreak ? edited[line]! : edited[line]!.replace(/[\r\n]+$/, ''),
        getText: () => edited.join(''),
      })
    }
  }

  // After lines were added or removed, the library writes the drawn rows first and then looks
  // for the others by comparing with the old text. That has to be the old one everywhere:
  // otherwise it finds none of them, and they lose their colors.
  override applyDocumentChange(...change: Parameters<VirtualizedFileDiff<undefined>['applyDocumentChange']>) {
    const { lines, rows } = this.editedRows()
    const drawn = [...this.overwritten.keys()].map((line) => [line, rows[line]] as const)
    for (const [line, { text, row }] of this.overwritten) {
      if (text !== undefined) {
        lines[line] = text
        rows[line] = row
      }
    }
    lines.length = Math.min(lines.length, this.overwrittenOf)
    super.applyDocumentChange(...change)
    const next = this.editedRows().rows
    for (const [line, row] of drawn) {
      if (line < next.length) {
        next[line] = row
      }
    }
    this.overwritten.clear()
    this.onLinesChange()
  }
}

/** Renders the editable diff of a large file. */
export function createLargeEditorDiff(
  host: HTMLElement,
  baseline: FileContents,
  file: FileContents,
  options: FileDiffOptions<undefined>,
  lineHeight: number,
  editor: Editor<undefined>,
  beforeRender: (fileDiff: FileDiff<undefined>) => void,
) {
  const { container, virtualizer, dispose } = createWindow(host)
  const parsed = parseDiffFromFile(baseline, file)
  const unsafeCSS = (options.unsafeCSS ?? '') + buildLargeFileCss(parsed, true)
  const fileDiff = new EditedFileDiff({ ...options, unsafeCSS }, virtualizer, { lineHeight })
  beforeRender(fileDiff)
  fileDiff.render({ oldFile: baseline, newFile: file, fileDiff: parsed, fileContainer: container })
  const releaseSelection = keepSelectionRendered(host, container, virtualizer, fileDiff)
  const { select, showCaret, dispose: releaseEditorSelection } = createEditorSelection(host, editor, container, fileDiff)
  fileDiff.onLinesChange = showCaret
  const releasePageKeys = handlePageKeys(host, editor, container, fileDiff, select)
  return {
    fileDiff,
    dispose() {
      releaseSelection()
      releasePageKeys()
      releaseEditorSelection()
      fileDiff.cleanUp()
      dispose()
    },
  }
}

type SelectInEditor = (anchor: Position, focus: Position) => void

/**
 * Selects in the document of the editor, whichever rows are rendered. The browser
 * can only select from a rendered row, and renders while scrolling disturb it.
 */
function createEditorSelection(
  host: HTMLElement,
  editor: Editor<undefined>,
  container: HTMLElement,
  fileDiff: VirtualizedFileDiff<undefined>,
) {
  // The start of the selection that the pressed mouse button makes.
  let anchor: Position | null = null
  let extending = false
  let startRowLost = false
  let pressed = false
  let pointer = { x: 0, y: 0 }
  let released = true
  let scrollFrame = 0
  let releaseFrame = 0
  let unknownToBrowser = false
  let jumpFramesLeft = 0
  let jumpFrame = 0
  let caretFrame = 0
  let beforeInput: ReturnType<typeof readView> | null = null
  // Since a press or a key that the browser handles itself, until the editor has the new selection.
  let browserMoves = false

  function select(start: Position, end: Position) {
    const order = end.line - start.line || end.character - start.character
    editor.setSelections([order < 0
      ? { start: end, end: start, direction: 'backward' }
      : { start, end, direction: order > 0 ? 'forward' : 'none' }])
    unknownToBrowser = true
    browserMoves = false
  }

  // After every render the editor puts the caret of the browser back to its own
  // and ignores the browser for two frames. Both would undo a click or a drag.
  const focusEditor = editor.focus
  editor.focus = (options) => {
    if (!pressed || options?.lineNumber !== undefined) {
      focusEditor.call(editor, options)
    }
  }

  /** Once its start row is gone, the browser goes on from some other row, also when that row returns. */
  function browserSelects() {
    if (!anchor || extending || startRowLost) {
      return !anchor
    }
    startRowLost = !container.shadowRoot!.querySelector(editableRow(anchor.line))
    if (startRowLost) {
      // A double click starts the selection at the word.
      const selection = editor.getState().selections?.at(-1)
      const start = selection?.direction === -1 ? selection.end : selection?.start
      anchor = start?.line === anchor.line ? start : anchor
    }
    return !startRowLost
  }

  function selectToPointer() {
    const end = editablePosition(host, container, pointer)
    if (anchor && end) {
      select(anchor, end)
    }
  }

  /** Whether the editor still has to draw its caret, although the line can have a row. */
  function caretIsMissing() {
    const selection = container.shadowRoot!.querySelector('[data-caret]') ? undefined : editor.getState().selections?.at(-1)
    if (!selection) {
      return false
    }
    const { line } = selection.direction === -1 ? selection.start : selection.end
    // The empty line after a final line break never has a row.
    return fileDiff.getLinePosition(line + 1) !== undefined
  }

  /** The ends of the selection of the browser as positions in the document of the editor. */
  function browserSelection() {
    const selection = shadowSelection(container)
    return [[selection?.anchorNode, selection?.anchorOffset], [selection?.focusNode, selection?.focusOffset]].map(([end, offset]) => {
      const node = end as Node | null | undefined
      const row = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-line]')
      return node && row ? { line: Number(row.dataset.line) - 1, character: textOffset(row, node, offset as number) } : null
    })
  }

  /**
   * Whether the browser only reports what the editor has selected itself. The editor must not take
   * that over: the browser knows only the drawn rows, and they can still have their old text.
   */
  function isEcho() {
    const selection = browserMoves || pressed ? undefined : editor.getState().selections?.at(-1)
    return Boolean(selection) && browserSelection().every((end) =>
      end && end.line >= selection!.start.line && end.line <= selection!.end.line)
  }

  const readView = () => ({ selections: editor.getState().selections, scrollTop: host.scrollTop })

  function rememberView() {
    beforeInput = readView()
    const selection = beforeInput.selections?.at(-1)
    const known = [selection?.start, selection?.end].map(end => `${end?.line}:${end?.character}`).sort().join()
    // A press right before this key may not have been reported yet.
    if (browserMoves && browserSelection().map(end => `${end?.line}:${end?.character}`).sort().join() === known) {
      browserMoves = false
    }
  }

  /**
   * A key can move the caret to a row that only the next renders show. Until the
   * editor draws its caret there, the browser still has the old one or, when its
   * row goes away, some other one. The editor must not take that over.
   */
  function followJump(event: Event) {
    const { selections, scrollTop } = readView()
    // The keys that the editor leaves to the browser, for example to move by words on macOS.
    if (event instanceof KeyboardEvent && !event.defaultPrevented && /^(Arrow|Page|Home|End)/.test(event.key)) {
      browserMoves = true
    }
    // Select all also ends in a row that is not drawn, but leaves the view where it is.
    if (selections !== beforeInput?.selections && scrollTop !== beforeInput?.scrollTop && caretIsMissing()) {
      jumpFramesLeft = JUMP_FRAMES
      cancelAnimationFrame(jumpFrame)
      jumpFrame = requestAnimationFrame(waitForCaret)
    }
  }

  function waitForCaret() {
    jumpFramesLeft = caretIsMissing() ? jumpFramesLeft - 1 : 0
    if (jumpFramesLeft > 0) {
      jumpFrame = requestAnimationFrame(waitForCaret)
    }
  }

  function endJump() {
    jumpFramesLeft = 0
    cancelAnimationFrame(jumpFrame)
  }

  /**
   * The library scrolls to the caret one frame after a paste. When the caret is some rows below
   * the window, the render in between has already taken its row away.
   */
  function showCaret() {
    const { scrollTop } = host
    cancelAnimationFrame(caretFrame)
    caretFrame = requestAnimationFrame(() => {
      caretFrame = requestAnimationFrame(() => {
        const focused = container.shadowRoot!.activeElement?.matches('[contenteditable="true"]')
        if (!focused || host.scrollTop !== scrollTop || !caretIsMissing()) {
          return
        }
        const selection = editor.getState().selections!.at(-1)!
        const { line } = selection.direction === -1 ? selection.start : selection.end
        host.scrollTop = fileDiff.getLinePosition(line + 1)!.top - host.clientHeight / 2
      })
    })
  }

  function handlePointerDown(event: PointerEvent) {
    endJump()
    browserMoves = true
    anchor = null
    extending = false
    startRowLost = false
    const target = event.composedPath()[0]
    if (event.pointerType !== 'mouse' || event.button !== 0 || !(target instanceof Node) || !isEditable(target)) {
      return
    }
    cancelAnimationFrame(releaseFrame)
    pressed = true
    released = false
    pointer = { x: event.clientX, y: event.clientY }
    const position = editablePosition(host, container, pointer)
    const selection = editor.getState().selections?.at(-1)
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey
    extending = Boolean(event.shiftKey && plain && position && selection)
    if (extending) {
      anchor = selection!.direction === -1 ? selection!.end : selection!.start
      event.stopPropagation()
      if (!container.shadowRoot?.activeElement?.matches('[contenteditable="true"]')) {
        editor.focus({ lineNumber: position!.line + 1, character: position!.character, preventScroll: true })
      }
      selectToPointer()
      return
    }
    if (unknownToBrowser && !event.shiftKey) {
      // A click where the browser still has its caret would change nothing for
      // it, and the editor would keep the selection.
      shadowSelection(container)?.removeAllRanges()
    }
    unknownToBrowser = false
    anchor = plain && !event.shiftKey ? position : null
    // Ends two ignored frames that have already begun. This press focuses again.
    editor.blur()
  }

  function handleMouseDown(event: MouseEvent) {
    if (extending) {
      event.preventDefault()
    }
  }

  function handlePointerMove(event: PointerEvent) {
    if (!pressed || released || !anchor) {
      return
    }
    pointer = { x: event.clientX, y: event.clientY }
    if (!browserSelects()) {
      selectToPointer()
    }
  }

  function handleScroll() {
    if (!pressed || !anchor) {
      return
    }
    // The rows for the new position are there after the next frame.
    cancelAnimationFrame(scrollFrame)
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = requestAnimationFrame(() => {
        if (pressed && !released && !browserSelects()) {
          selectToPointer()
        }
      })
    })
  }

  function handleSelectionChange(event: Event) {
    if ((jumpFramesLeft > 0 && caretIsMissing()) || isEcho()) {
      unknownToBrowser = true
      event.stopPropagation()
    } else if (pressed && !browserSelects()) {
      event.stopPropagation()
    }
  }

  function handlePointerUp(event: PointerEvent) {
    if (!pressed || released) {
      return
    }
    released = true
    if (event.type === 'pointerup' && !browserSelects()) {
      pointer = { x: event.clientX, y: event.clientY }
      selectToPointer()
    }
    if (extending) {
      // The editor would take over the caret that the browser got with the focus.
      event.stopPropagation()
    }
    // The browser reports the last change of its selection a little later.
    releaseFrame = requestAnimationFrame(() => {
      releaseFrame = requestAnimationFrame(() => {
        pressed = false
        extending = false
        anchor = null
      })
    })
  }

  host.addEventListener('pointerdown', handlePointerDown, { capture: true })
  host.addEventListener('mousedown', handleMouseDown, { capture: true })
  host.addEventListener('wheel', endJump, { passive: true })
  for (const type of ['keydown', 'beforeinput']) {
    window.addEventListener(type, rememberView, { capture: true })
    window.addEventListener(type, followJump)
  }
  window.addEventListener('pointermove', handlePointerMove)
  host.addEventListener('scroll', handleScroll, { passive: true })
  window.addEventListener('selectionchange', handleSelectionChange, { capture: true })
  window.addEventListener('pointerup', handlePointerUp, { capture: true })
  window.addEventListener('pointercancel', handlePointerUp, { capture: true })
  return {
    select,
    showCaret,
    dispose() {
      host.removeEventListener('pointerdown', handlePointerDown, { capture: true })
      host.removeEventListener('mousedown', handleMouseDown, { capture: true })
      host.removeEventListener('wheel', endJump)
      for (const type of ['keydown', 'beforeinput']) {
        window.removeEventListener(type, rememberView, { capture: true })
        window.removeEventListener(type, followJump)
      }
      window.removeEventListener('pointermove', handlePointerMove)
      host.removeEventListener('scroll', handleScroll)
      window.removeEventListener('selectionchange', handleSelectionChange, { capture: true })
      window.removeEventListener('pointerup', handlePointerUp, { capture: true })
      window.removeEventListener('pointercancel', handlePointerUp, { capture: true })
      cancelAnimationFrame(scrollFrame)
      cancelAnimationFrame(releaseFrame)
      cancelAnimationFrame(jumpFrame)
      cancelAnimationFrame(caretFrame)
      editor.focus = focusEditor
    },
  }
}

export const editableRow = (line: number) => `[contenteditable="true"] [data-line="${line + 1}"]:not([data-line-type="change-deletion"])`

/** The position in the document of the editor under the mouse, or at the nearest edge of the view. */
function editablePosition(host: HTMLElement, container: HTMLElement, pointer: { x: number; y: number }): Position | null {
  const root = container.shadowRoot!
  const content = root.querySelector('[contenteditable="true"]')
  const column = content?.closest('[data-code]')?.getBoundingClientRect()
  if (!content || !column) {
    return null
  }
  const box = host.getBoundingClientRect()
  const text = content.getBoundingClientRect()
  const x = Math.min(Math.max(pointer.x, column.left + 1, text.left + 1), column.right - 2, text.right - 2)
  const y = Math.min(Math.max(pointer.y, box.top + 1), box.top + host.clientHeight - 2)
  const target = root.elementFromPoint(x, y)
  const row = target && isEditable(target) ? target.closest<HTMLElement>('[data-line]') : null
  if (!row || row.dataset.lineType === 'change-deletion') {
    return null
  }
  const caret = document.caretPositionFromPoint(x, y, { shadowRoots: [root] })
  return {
    line: Number(row.dataset.line) - 1,
    character: caret && row.contains(caret.offsetNode) ? textOffset(row, caret.offsetNode, caret.offset) : 0,
  }
}

/**
 * Handles Page Up and Page Down for a windowed editor. Without it the browser
 * moves the caret, but the scrolling that follows replaces rows and puts the
 * old caret back. Moves as far as the browser does in a fully rendered file.
 */
function handlePageKeys(
  host: HTMLElement,
  editor: Editor<undefined>,
  container: HTMLElement,
  fileDiff: VirtualizedFileDiff<undefined>,
  select: SelectInEditor,
) {
  function handleKeydown(event: KeyboardEvent) {
    if (
      (event.key !== 'PageUp' && event.key !== 'PageDown') ||
      event.ctrlKey || event.metaKey || event.altKey ||
      !(event.composedPath()[0] instanceof Node) || !isEditable(event.composedPath()[0] as Node)
    ) {
      return
    }
    const selections = editor.getState().selections
    // The browser leaves several cursors where they are.
    if (selections?.length !== 1) {
      return
    }
    const selection = selections[0]!
    const backward = selection.direction === -1
    const caret = backward ? selection.start : selection.end
    const anchor = backward ? selection.end : selection.start
    // The editor also counts a lone carriage return as a line break.
    const lines = editor.getText().split(/\r\n|\r|\n/)
    const topOfLine = (index: number) => fileDiff.getLinePosition(index + 1)?.top
    // The empty line after a final line break has no row of its own.
    const lastLine = topOfLine(lines.length - 1) === undefined ? lines.length - 2 : lines.length - 1
    const startLine = Math.min(caret.line, lastLine)
    if (startLine < 0 || topOfLine(startLine) === undefined) {
      return
    }
    event.preventDefault()
    // The distance Chromium uses. Only macOS limits the overlap of two pages.
    const mac = /mac/i.test(navigator.platform)
    const height = window.innerHeight
    const distance = mac ? Math.max(height * 0.875, height - 40) : height * 0.875
    const line = findPageTarget(
      (index) => topOfLine(index) ?? Infinity,
      lastLine + 1,
      startLine,
      event.key === 'PageDown' ? distance : -distance,
    )
    const column = visualWidth((lines[caret.line] ?? '').slice(0, caret.character))
    const character = characterAtColumn(lines[line]!, column)
    const target = { line, character }
    select(event.shiftKey ? anchor : target, target)
    if (!event.shiftKey) {
      // Chromium also moves the caret to the top of the view, on macOS to its center.
      const caretElement = container.shadowRoot?.querySelector('[data-caret]')
      if (caretElement) {
        const top = caretElement.getBoundingClientRect().top - host.getBoundingClientRect().top
        host.scrollTop += mac ? top - host.clientHeight / 2 : top
      }
    }
  }

  host.addEventListener('keydown', handleKeydown, { capture: true })
  return () => host.removeEventListener('keydown', handleKeydown, { capture: true })
}

export function textOffset(row: HTMLElement, node: Node, offset: number) {
  const range = document.createRange()
  range.setStart(row, 0)
  range.setEnd(node, offset)
  return range.toString().length
}

/** The position in `line` closest to a visual column without passing it. */
export function characterAtColumn(line: string, column: number) {
  let width = 0
  // Never between the two halves of an emoji.
  for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(line)) {
    width += segment === '\t' ? TAB_SIZE - (width % TAB_SIZE) : segment.length
    if (width > column) {
      return index
    }
  }
  return line.length
}

/** The line furthest from `line` whose top is at most `distance` pixels away. */
export function findPageTarget(
  topOfLine: (line: number) => number,
  lineCount: number,
  line: number,
  distance: number,
) {
  const start = topOfLine(line)
  let near = line
  let far = distance > 0 ? lineCount - 1 : 0
  while (distance > 0 ? near < far : near > far) {
    const middle = distance > 0 ? Math.ceil((near + far) / 2) : Math.floor((near + far) / 2)
    if (Math.abs(topOfLine(middle) - start) <= Math.abs(distance)) {
      near = middle
    } else {
      far = middle - Math.sign(distance)
    }
  }
  return near
}

/** Renders one large diff inside `host`, which must be the scroll container. */
export function createLargeFileDiff<LAnnotation>(
  host: HTMLElement,
  options: FileDiffOptions<LAnnotation>,
  lineHeight: number,
  workerPool: WorkerPoolManager,
) {
  const { container, virtualizer, dispose } = createWindow(host)
  const fileDiff = new VirtualizedFileDiff<LAnnotation>(options, virtualizer, { lineHeight }, workerPool)
  const releaseSelection = keepSelectionRendered(host, container, virtualizer, fileDiff)

  function forgetMeasuredHeights() {
    // The library's public way to recompute the total height in place.
    fileDiff.invalidateEditSessionLayout()
  }

  return {
    container,
    fileDiff,
    setLineHeight(nextLineHeight: number) {
      if (nextLineHeight === lineHeight) {
        return
      }
      lineHeight = nextLineHeight
      fileDiff.setMetrics({ lineHeight })
      forgetMeasuredHeights()
    },
    /** For a change that shows or hides rows inside the diff. */
    forgetMeasuredHeights,
    /** Goes near a line and draws its row at once, also when it has just been unfolded. */
    drawLine(lineNumber: number, side: 'deletions' | 'additions') {
      virtualizer['computeRenderRangeAndEmit']()
      host.scrollTop = fileDiff.getLinePosition(lineNumber, side)?.top ?? host.scrollTop
      virtualizer.markDOMDirty()
      virtualizer['computeRenderRangeAndEmit']()
    },
    dispose() {
      releaseSelection()
      fileDiff.cleanUp()
      dispose()
    },
  }
}

/**
 * A browser selection and the focus of a comment only survive while their rows
 * stay in the DOM, so the rendered range stretches back to them.
 */
function keepSelectionRendered<LAnnotation>(
  host: HTMLElement,
  container: HTMLElement,
  virtualizer: RowKeepingVirtualizer,
  fileDiff: VirtualizedFileDiff<LAnnotation>,
) {
  // Where the view was when the selection started and when it ended.
  let selectionScrollTop = 0
  let selectionEndScrollTop = 0
  let pressed = false
  let selectedAll = false
  let droppedCaret: ReturnType<typeof describeCaret> = null

  // One view more on each side: rows move a little when estimated heights get measured.
  const selectionRows = () => ({
    top: Math.max(0, Math.min(selectionScrollTop, selectionEndScrollTop) - host.clientHeight),
    bottom: Math.max(selectionScrollTop, selectionEndScrollTop) + 2 * host.clientHeight,
  })

  function neededRows() {
    if (selectedAll) {
      return { top: 0, bottom: host.scrollHeight }
    }
    // Comments are children of the container. The editor focuses the container itself.
    if (document.activeElement !== container && container.contains(document.activeElement)) {
      return selectionRows()
    }
    const selection = shadowSelection(container)
    const anchor = selection?.anchorNode
    if (!selection || !anchor || !container.shadowRoot?.contains(anchor) || isEditable(anchor)) {
      return null
    }
    if (selection.isCollapsed && Math.abs(host.scrollTop - selectionScrollTop) > CARET_KEEP_DISTANCE_PX) {
      // Afterwards the browser puts its caret into another row, so only the first call counts.
      droppedCaret ??= describeCaret(anchor, selection.anchorOffset)
      return null
    }
    return selectionRows()
  }

  /** Renders the rows at once, for a browser action that needs them right after this event. */
  function renderNow(rows: VirtualWindowSpecs) {
    virtualizer.kept = rows
    fileDiff.onRender(true)
    virtualizer.instanceChanged(fileDiff, true)
  }

  function handlePointerDown(event: PointerEvent) {
    // A press on the scrollbar hits the host itself and leaves the selection alone.
    if (event.pointerType !== 'mouse' || event.button !== 0 || event.composedPath()[0] === host) {
      return
    }
    selectedAll = false
    pressed = true
    selectionEndScrollTop = host.scrollTop
    if (!event.shiftKey) {
      selectionScrollTop = host.scrollTop
    } else if (droppedCaret) {
      renderNow(selectionRows())
      const caret = droppedCaret.find(container)
      if (caret) {
        shadowSelection(container)?.collapse(caret.node, caret.offset)
      }
    }
    droppedCaret = null
  }

  function handlePointerUp() {
    if (pressed) {
      pressed = false
      selectionEndScrollTop = host.scrollTop
    }
  }

  function handleScroll() {
    // The virtualizer reads this in the render that the same scroll event queues.
    virtualizer.config.overscrollSize = overscrollPx()
    virtualizer.kept = neededRows()
  }

  function handleKeydown(event: KeyboardEvent) {
    const target = event.composedPath()[0]
    const editing = target instanceof HTMLElement &&
      (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))
    if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.defaultPrevented && !editing) {
      selectedAll = true
      droppedCaret = null
      renderNow({ top: 0, bottom: host.scrollHeight })
    }
  }

  host.addEventListener('pointerdown', handlePointerDown)
  window.addEventListener('pointerup', handlePointerUp, { capture: true })
  host.addEventListener('scroll', handleScroll, { passive: true })
  window.addEventListener('keydown', handleKeydown)

  return () => {
    host.removeEventListener('pointerdown', handlePointerDown)
    window.removeEventListener('pointerup', handlePointerUp, { capture: true })
    host.removeEventListener('scroll', handleScroll)
    window.removeEventListener('keydown', handleKeydown)
  }
}

export function shadowSelection(container: HTMLElement) {
  const root = container.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null
  return root?.getSelection?.() ?? null
}

/** Remembers a caret in a way that still finds it after its row was rendered again. */
function describeCaret(node: Node, offset: number) {
  const row = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-line]')
  const column = row?.closest<HTMLElement>('[data-code]')
  if (!row || !column) {
    return null
  }
  const side = ['data-deletions', 'data-additions', 'data-unified'].find((name) => column.hasAttribute(name))
  const selector = `[${side}] [data-content] [data-line-index="${row.dataset.lineIndex}"]`
  const character = textOffset(row, node, offset)
  return {
    find(container: HTMLElement) {
      const found = container.shadowRoot?.querySelector<HTMLElement>(selector)
      return found ? textPosition(found, character) : null
    },
  }
}

/** The text node and offset of a character in a rendered row. */
export function textPosition(row: HTMLElement, character: number) {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let rest = character
  while (walker.nextNode()) {
    const text = walker.currentNode as Text
    if (rest <= text.length) {
      return { node: text as Node, offset: rest }
    }
    rest -= text.length
  }
  return { node: row as Node, offset: 0 }
}

// The editor draws its own caret and selection from its document.
function isEditable(node: Node) {
  const element = node instanceof Element ? node : node.parentElement
  return Boolean(element?.closest('[contenteditable="true"]'))
}

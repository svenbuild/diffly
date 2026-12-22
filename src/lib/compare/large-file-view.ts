import {
  VirtualizedFileDiff,
  Virtualizer,
  parseDiffFromFile,
  type FileContents,
  type FileDiffMetadata,
  type FileDiffOptions,
} from '@pierre/diffs'
import type { WorkerPoolManager } from '@pierre/diffs/worker'

// Files with more lines than this only keep the rows around the viewport in
// the DOM. Smaller files render completely, which is fast enough.
export const LARGE_FILE_LINE_COUNT = 1000

const OVERSCROLL_PX = 1000
// The browser moves the caret by a page only onto rows that already exist.
const EDITOR_OVERSCROLL_PX = 3000
// How far a plain caret keeps its row rendered, so that scrolling and then
// Shift+clicking still selects everything in between.
const CARET_KEEP_DISTANCE_PX = 20_000
const TAB_SIZE = 2

export function isLargeFile(...texts: string[]) {
  return texts.some((text) => hasMoreLinesThan(text, LARGE_FILE_LINE_COUNT))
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
    let width = 0
    for (let position = 0; position < line.length; position += 1) {
      width += line[position] === '\t' ? TAB_SIZE - (width % TAB_SIZE) : 1
    }
    longest = Math.max(longest, width)
  }
  return longest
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

/** Makes `host`, the scroll container, render only what is near its viewport. */
function createWindow(host: HTMLElement, overscrollPx: number) {
  const container = document.createElement('diffs-container')
  host.append(container)
  if (container.offsetHeight === 0) {
    // Until the first rows arrive, an empty container would make the virtualizer
    // hold on to its bottom edge and end up at the end of the file.
    container.style.minHeight = '1px'
  }
  host.style.overflowAnchor = 'none'
  const virtualizer = new Virtualizer({ overscrollSize: overscrollPx })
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

/** Renders the editable diff of a large file. */
export function createLargeEditorDiff(
  host: HTMLElement,
  baseline: FileContents,
  file: FileContents,
  options: FileDiffOptions<undefined>,
  lineHeight: number,
) {
  const { container, virtualizer, dispose } = createWindow(host, EDITOR_OVERSCROLL_PX)
  const parsed = parseDiffFromFile(baseline, file)
  const unsafeCSS = (options.unsafeCSS ?? '') + buildLargeFileCss(parsed, true)
  const fileDiff = new VirtualizedFileDiff<undefined>({ ...options, unsafeCSS }, virtualizer, { lineHeight })
  fileDiff.render({ oldFile: baseline, newFile: file, fileDiff: parsed, fileContainer: container })
  const releaseSelection = keepSelectionRendered(host, container, virtualizer, fileDiff)
  const releasePageKeys = syncCaretAfterPageKeys(host)
  return {
    fileDiff,
    dispose() {
      releaseSelection()
      releasePageKeys()
      fileDiff.cleanUp()
      dispose()
    },
  }
}

/**
 * Page Up and Page Down move the caret in the browser, which also scrolls. The
 * editor learns about the new caret from `selectionchange`, but that comes after
 * the render that the scroll causes, and the render puts the old caret back.
 * This tells the editor before that render.
 */
function syncCaretAfterPageKeys(host: HTMLElement) {
  let pageKeyPressed = false

  function handleKeydown(event: KeyboardEvent) {
    pageKeyPressed = event.key === 'PageUp' || event.key === 'PageDown'
  }

  function handleScroll() {
    if (pageKeyPressed) {
      document.dispatchEvent(new Event('selectionchange'))
    }
  }

  function handlePointerInput() {
    pageKeyPressed = false
  }

  host.addEventListener('keydown', handleKeydown, { capture: true })
  host.addEventListener('scroll', handleScroll, { passive: true })
  host.addEventListener('pointerdown', handlePointerInput, { capture: true })
  host.addEventListener('wheel', handlePointerInput, { capture: true, passive: true })
  return () => {
    host.removeEventListener('keydown', handleKeydown, { capture: true })
    host.removeEventListener('scroll', handleScroll)
    host.removeEventListener('pointerdown', handlePointerInput, { capture: true })
    host.removeEventListener('wheel', handlePointerInput, { capture: true })
  }
}

/** Renders one large diff inside `host`, which must be the scroll container. */
export function createLargeFileDiff<LAnnotation>(
  host: HTMLElement,
  options: FileDiffOptions<LAnnotation>,
  lineHeight: number,
  workerPool: WorkerPoolManager,
) {
  const { container, virtualizer, dispose } = createWindow(host, OVERSCROLL_PX)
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
  virtualizer: Virtualizer,
  fileDiff: VirtualizedFileDiff<LAnnotation>,
) {
  const defaultOverscroll = virtualizer.config.overscrollSize
  let selectionScrollTop = 0
  let selectedAll = false

  function overscroll() {
    if (selectedAll) {
      return host.scrollHeight
    }
    const distance = Math.abs(host.scrollTop - selectionScrollTop)
    const reachingBack = Math.max(defaultOverscroll, distance + host.clientHeight)
    // Comments are children of the container. The editor focuses the container itself.
    if (document.activeElement !== container && container.contains(document.activeElement)) {
      return reachingBack
    }
    const root = container.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null
    const selection = root?.getSelection?.()
    const anchor = selection?.anchorNode
    if (!selection || !anchor || !root?.contains(anchor) || isEditable(anchor)) {
      return defaultOverscroll
    }
    return selection.isCollapsed && distance > CARET_KEEP_DISTANCE_PX ? defaultOverscroll : reachingBack
  }

  function handlePointerDown(event: PointerEvent) {
    selectedAll = false
    if (!event.shiftKey) {
      selectionScrollTop = host.scrollTop
    }
  }

  function handleScroll() {
    // The virtualizer reads this in the render that the same scroll event queues.
    virtualizer.config.overscrollSize = overscroll()
  }

  function handleKeydown(event: KeyboardEvent) {
    const target = event.composedPath()[0]
    const editing = target instanceof HTMLElement &&
      (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName))
    if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.defaultPrevented && !editing) {
      selectedAll = true
      virtualizer.config.overscrollSize = host.scrollHeight
      virtualizer.instanceChanged(fileDiff, true)
    }
  }

  host.addEventListener('pointerdown', handlePointerDown)
  host.addEventListener('scroll', handleScroll, { passive: true })
  window.addEventListener('keydown', handleKeydown)

  return () => {
    host.removeEventListener('pointerdown', handlePointerDown)
    host.removeEventListener('scroll', handleScroll)
    window.removeEventListener('keydown', handleKeydown)
  }
}

// The editor draws its own caret and selection from its document.
function isEditable(node: Node) {
  const element = node instanceof Element ? node : node.parentElement
  return Boolean(element?.closest('[contenteditable="true"]'))
}

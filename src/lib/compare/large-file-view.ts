import {
  DEFAULT_VIRTUAL_FILE_METRICS,
  VirtualizedFile,
  VirtualizedFileDiff,
  Virtualizer,
  parseDiffFromFile,
  type FileContents,
  type FileDiffMetadata,
  type FileDiffOptions,
  type FileOptions,
} from '@pierre/diffs'
import type { WorkerPoolManager } from '@pierre/diffs/worker'

// Files with more lines than this only keep the rows around the viewport in
// the DOM. Smaller files render completely, which is fast enough.
export const LARGE_FILE_LINE_COUNT = 1000

const OVERSCROLL_PX = 1000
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
function createWindow(host: HTMLElement) {
  const container = document.createElement('diffs-container')
  host.append(container)
  if (container.offsetHeight === 0) {
    // Until the first rows arrive, an empty container would make the virtualizer
    // hold on to its bottom edge and end up at the end of the file.
    container.style.minHeight = '1px'
  }
  host.style.overflowAnchor = 'none'
  const virtualizer = new Virtualizer({ overscrollSize: OVERSCROLL_PX })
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

/** Renders a large file for the editor, on its own or next to `baseline`. */
export function createLargeEditorView(
  host: HTMLElement,
  file: FileContents,
  baseline: FileContents | null,
  options: FileOptions<undefined> & FileDiffOptions<undefined>,
  lineHeight: number,
) {
  const { container, virtualizer, dispose } = createWindow(host)
  let view: VirtualizedFile | VirtualizedFileDiff
  if (baseline) {
    const fileDiff = parseDiffFromFile(baseline, file)
    const unsafeCSS = (options.unsafeCSS ?? '') + buildLargeFileCss(fileDiff, true)
    view = new VirtualizedFileDiff({ ...options, unsafeCSS }, virtualizer, { lineHeight })
    view.render({ oldFile: baseline, newFile: file, fileDiff, fileContainer: container })
  } else {
    const lines = file.contents.split('\n')
    const unsafeCSS = (options.unsafeCSS ?? '') + minColumnWidthCss('', longestLine(lines, 0, lines.length))
    view = new VirtualizedFile({ ...options, unsafeCSS }, virtualizer, { ...DEFAULT_VIRTUAL_FILE_METRICS, lineHeight })
    view.render({ file, fileContainer: container })
  }
  return {
    view,
    dispose() {
      view.cleanUp()
      dispose()
    },
  }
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
  let selectionScrollTop = 0
  let selectedAll = false

  // A browser selection and the focus of a comment only survive while their
  // rows stay in the DOM, so the rendered range stretches back to them.
  function overscrollForSelection() {
    if (selectedAll) {
      return host.scrollHeight
    }
    const distance = Math.abs(host.scrollTop - selectionScrollTop)
    const reachingBack = Math.max(OVERSCROLL_PX, distance + host.clientHeight)
    if (container.contains(document.activeElement)) {
      return reachingBack
    }
    const root = container.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null
    const selection = root?.getSelection?.()
    if (!selection || selection.rangeCount === 0 || !root?.contains(selection.anchorNode)) {
      return OVERSCROLL_PX
    }
    return selection.isCollapsed && distance > CARET_KEEP_DISTANCE_PX ? OVERSCROLL_PX : reachingBack
  }

  function forgetMeasuredHeights() {
    // The library's public way to recompute the total height in place.
    fileDiff.invalidateEditSessionLayout()
  }

  function handlePointerDown(event: PointerEvent) {
    selectedAll = false
    if (!event.shiftKey) {
      selectionScrollTop = host.scrollTop
    }
  }

  function handleScroll() {
    // The virtualizer reads this in the render that the same scroll event queues.
    virtualizer.config.overscrollSize = overscrollForSelection()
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
      host.removeEventListener('pointerdown', handlePointerDown)
      host.removeEventListener('scroll', handleScroll)
      window.removeEventListener('keydown', handleKeydown)
      fileDiff.cleanUp()
      dispose()
    },
  }
}

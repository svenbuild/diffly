import type { AnnotationSide, DiffLineAnnotation, FileDiffMetadata } from '@pierre/diffs'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import type { CompareViewerSettings } from '../types'
import { inlineDraftKey } from './inline-drafts'

const CONTEXT_LINES = 3
/** Enough to tell lines apart. A file with one huge line must still fit into the storage. */
const LINE_LENGTH = 200

type FoldSettings = Pick<CompareViewerSettings, 'expandUnchanged' | 'collapsedContextThreshold'>

/**
 * Keeps the boxes of comments that are not sent yet at their line when the file changes, by the rule for sent
 * comments: exactly one line has the same text and the same lines around it. Otherwise the box goes to the
 * nearest line on screen and says so, because sending ties the comment to that line.
 */
export function placeDrafts(annotations: DiffLineAnnotation<DifflyCommentAnnotation>[], diff: FileDiffMetadata, revision: string, settings: FoldSettings) {
  const view = [revision, settings.expandUnchanged, settings.collapsedContextThreshold].join(':')
  const sides: Partial<Record<AnnotationSide, SideLines>> = {}
  const linesOf = (side: AnnotationSide) => sides[side] ??= readSide(diff, side, settings)
  for (const annotation of annotations) {
    const { metadata, lineNumber } = annotation
    if (!metadata.draft || metadata.placedIn === view) continue
    metadata.placedIn = view
    const isNew = !metadata.draftKey
    metadata.draftKey ??= freeDraftKey(annotation, annotations)
    if (!metadata.draftKey) continue
    const [, side, number] = metadata.draftKey.split(':') as [string, AnnotationSide, string]
    const line = Number(number)
    const { texts, numbers, shown } = linesOf(side)
    // Older versions stored only the number of the line.
    if (!metadata.anchor && (isNew || nearest(shown, line) === line)) {
      metadata.anchor = { revision, lines: Array.from({ length: 2 * CONTEXT_LINES + 1 }, (_, index) => texts.get(line - CONTEXT_LINES + index) ?? null) }
    }
    if (isNew) continue
    const { anchor } = metadata
    const text = anchor?.lines[CONTEXT_LINES]
    const same = numbers.get(text ?? null) ?? []
    const found = anchor?.revision === revision ? [line] : same.filter((item) => anchor?.lines
      .every((value, index) => value === null || texts.get(item - CONTEXT_LINES + index) === value))
    const certain = found.length === 1 && nearest(shown, found[0]!) === found[0]
    metadata.notice = certain ? '' : `The code around this comment changed or is folded. It was for line ${line}${text ? `: “${text.trim()}”` : ''}. If you send it, it belongs to the line above this box.`
    annotation.side = shown.length ? side : side === 'additions' ? 'deletions' : 'additions'
    annotation.lineNumber = certain ? found[0]! : nearest(linesOf(annotation.side).shown, same.length === 1 ? same[0]! : lineNumber) ?? lineNumber
    // The box is drawn again at another line, and must not take the focus.
    if (annotation.lineNumber !== lineNumber) metadata.restored = true
    metadata.onPlaced?.()
  }
}

/** A box that has moved away keeps the key of its old line. A leading zero makes another key for the same line. */
function freeDraftKey(annotation: DiffLineAnnotation<DifflyCommentAnnotation>, annotations: DiffLineAnnotation<DifflyCommentAnnotation>[]) {
  let key = inlineDraftKey(annotation)
  while (key && annotations.some(({ metadata }) => metadata.draftKey === key)) key = key.replace(/:(?=\d)/, ':0')
  return key ?? undefined
}

interface SideLines {
  texts: Map<number, string>
  /** The lines with the same text. */
  numbers: Map<string | null, number[]>
  /** The first and last lines of the parts on screen. */
  shown: [number, number][]
}

/** All lines of a side, or only those in the patch if the diff has no more. */
function readSide(diff: FileDiffMetadata, side: AnnotationSide, settings: FoldSettings) {
  const lines = side === 'additions' ? diff.additionLines : diff.deletionLines
  const unfolded = settings.expandUnchanged ? Infinity : settings.collapsedContextThreshold
  const { texts, numbers, shown }: SideLines = { texts: new Map(), numbers: new Map(), shown: [] }
  let end = 0
  const add = (from: number, to: number, offset: number, visible: boolean) => {
    for (let index = from; index < to; index += 1) {
      const text = lines[index]!.slice(0, LINE_LENGTH).trimEnd(), same = numbers.get(text)
      texts.set(index + offset, text)
      if (same) same.push(index + offset)
      else numbers.set(text, [index + offset])
    }
    if (visible && to > from) shown.push([from + offset, to - 1 + offset])
    end = to
  }
  for (const hunk of diff.hunks) {
    const [start, index, count] = side === 'additions'
      ? [hunk.additionStart, hunk.additionLineIndex, hunk.additionCount]
      : [hunk.deletionStart, hunk.deletionLineIndex, hunk.deletionCount]
    add(end, index, 1, index - end <= unfolded)
    add(index, index + count, start - index, true)
  }
  add(end, lines.length, 1, lines.length - end <= unfolded)
  return { texts, numbers, shown }
}

function nearest(shown: SideLines['shown'], line: number) {
  let best: number | undefined
  for (const [first, last] of shown) {
    const item = Math.min(Math.max(line, first), last)
    if (best === undefined || Math.abs(item - line) < Math.abs(best - line)) best = item
  }
  return best
}

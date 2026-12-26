import type { FileDiff } from '@pierre/diffs'

/** Whether the line was shown already, is unfolded now, or is missing because the diff has only the changed parts. */
export function revealDiffLine(diff: Pick<FileDiff, 'fileDiff' | 'revealLine'>, side: 'deletions' | 'additions', lineNumber: number) {
  // The lines of both sides that end before the hunk, and right minus left at the end of the last one.
  const before = (start: number, count: number) => count === 0 ? start : start - 1
  let offset = 0
  for (const hunk of diff.fileDiff?.hunks ?? []) {
    const left = before(hunk.deletionStart, hunk.deletionCount)
    const right = before(hunk.additionStart, hunk.additionCount)
    const [start, count] = side === 'deletions' ? [left, hunk.deletionCount] : [right, hunk.additionCount]
    if (lineNumber <= start) break
    if (lineNumber <= start + count) return 'shown'
    offset = right + hunk.additionCount - left - hunk.deletionCount
  }
  if (diff.fileDiff?.isPartial) return 'missing'
  // Pierre only knows the numbers of the right side here.
  return diff.revealLine(side === 'deletions' ? lineNumber + offset : lineNumber) ? 'unfolded' : 'shown'
}

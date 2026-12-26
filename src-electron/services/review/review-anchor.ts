import { createHash } from 'node:crypto'
import type { ReviewAnchor } from '../../../src/lib/review-types'
import { CONTEXT_LINES, cutLine, linesMatch } from '../../../src/lib/review/line-match'

export function createReviewAnchor(input: {
  contents: string
  side: ReviewAnchor['side']
  lineNumber: number
  revision: string
}): ReviewAnchor {
  const lines = splitLines(input.contents)
  const index = input.lineNumber - 1
  if (index < 0 || index >= lines.length) throw new Error('Review line is outside the document.')
  return {
    side: input.side,
    lineNumber: input.lineNumber,
    revision: input.revision,
    lineHash: lineHash(lines[index] ?? ''),
    contextBefore: lines.slice(Math.max(0, index - CONTEXT_LINES), index),
    contextAfter: lines.slice(index + 1, index + 1 + CONTEXT_LINES),
  }
}

export function relocateReviewAnchor(
  anchor: ReviewAnchor,
  contents: string,
  revision: string,
): { anchor: ReviewAnchor; state: 'unchanged' | 'relocated' | 'outdated' } {
  if (anchor.revision === revision) return { anchor, state: 'unchanged' }
  const lines = splitLines(contents)
  const candidates: number[] = []
  const context = [...anchor.contextBefore, null, ...anchor.contextAfter]
  for (let index = 0; index < lines.length; index += 1) {
    // Comparing the context is much cheaper than hashing every line.
    if (!linesMatch(context, index - anchor.contextBefore.length, (at) => lines[at])) continue
    if (lineHash(lines[index] ?? '') === anchor.lineHash) candidates.push(index)
  }
  if (candidates.length !== 1) return { anchor, state: 'outdated' }
  return {
    anchor: createReviewAnchor({
      contents,
      side: anchor.side,
      lineNumber: candidates[0]! + 1,
      revision,
    }),
    state: 'relocated',
  }
}

export function lineHash(line: string) {
  return createHash('sha256').update(line).digest('hex')
}

/** Finds the line that was on screen in the file as it is now. */
export function findSeenLine(seen: (string | null)[], contents: string) {
  const lines = splitLines(contents).map(cutLine)
  const found = [...lines.keys()].filter((index) => linesMatch(seen, index - CONTEXT_LINES, (at) => lines[at]))
  if (found.length !== 1) throw new Error('The file has changed since it was loaded: press F5, check the line of this comment and send it again.')
  return found[0]! + 1
}

function splitLines(contents: string) {
  const lines = contents.split(/\r\n|\r|\n/)
  if (/\r\n$|\r$|\n$/.test(contents)) lines.pop()
  return lines
}

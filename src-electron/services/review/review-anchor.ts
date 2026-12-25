import { createHash } from 'node:crypto'
import type { ReviewAnchor } from '../../../src/lib/review-types'

const CONTEXT_LINES = 3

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
  for (let index = 0; index < lines.length; index += 1) {
    // Comparing the context is much cheaper than hashing every line.
    if (!contextMatches(lines, index, anchor)) continue
    if (lineHash(lines[index] ?? '') === anchor.lineHash) candidates.push(index)
  }
  const original = anchor.lineNumber - 1
  const index = candidates.length === 1 ? candidates[0]! : original
  if (!candidates.includes(index)) return { anchor, state: 'outdated' }
  return {
    anchor: createReviewAnchor({
      contents,
      side: anchor.side,
      lineNumber: index + 1,
      revision,
    }),
    state: 'relocated',
  }
}

export function lineHash(line: string) {
  return createHash('sha256').update(line).digest('hex')
}

function contextMatches(lines: string[], index: number, anchor: ReviewAnchor) {
  const { contextBefore, contextAfter } = anchor
  return contextBefore.every((line, offset) => lines[index - contextBefore.length + offset] === line) &&
    contextAfter.every((line, offset) => lines[index + 1 + offset] === line)
}

function splitLines(contents: string) {
  const lines = contents.split(/\r\n|\r|\n/)
  if (/\r\n$|\r$|\n$/.test(contents)) lines.pop()
  return lines
}

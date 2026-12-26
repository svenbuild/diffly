import type { Position } from '@pierre/diffs'
import { diffLines } from 'diff'

const lineEnd = /\r\n|\r|\n/g

/** Finds a place in the text again after another program has changed the text. If its line is gone, the nearest place counts. */
export function movedPosition(before: string, after: string): (position: Position) => Position {
  const [oldText, newText] = [before.replace(lineEnd, '\n'), after.replace(lineEnd, '\n')]
  const [oldLines, newLines] = [oldText.split('\n'), newText.split('\n')]
  // Without a result in time, the numbers of the lines have to do.
  const changes = diffLines(oldText, newText, { timeout: 300 }) ?? []
  return ({ line, character }) => {
    let [from, to] = [0, 0]
    for (const [index, { count, added, removed }] of changes.entries()) {
      if (!added && line < from + count) {
        const next = changes[index + 1]
        return inLine(line, removed ? mostSimilar(line, to, line - from, next?.added ? next.count : 1) : to + line - from, character)
      }
      if (!added) from += count
      if (!removed) to += count
    }
    return inLine(line, to + line - from, character)
  }

  function inLine(oldLine: number, line: number, character: number) {
    const newLine = Math.min(line, newLines.length - 1)
    const [oldRow, newRow] = [oldLines[oldLine] ?? '', newLines[newLine]!]
    const text = oldRow.trim()
    if (text && character < oldRow.trimEnd().length && newRow.includes(text)) {
      // The line was indented, or something was added before or behind it.
      return { line: newLine, character: Math.min(Math.max(character + newRow.indexOf(text) - oldRow.indexOf(text), 0), newRow.length) }
    }
    const rest = oldRow.slice(character)
    const fromEnd = !newRow.startsWith(oldRow.slice(0, character)) && newRow.endsWith(rest)
    return { line: newLine, character: fromEnd ? newRow.length - rest.length : Math.min(character, newRow.length) }
  }

  /** Of the lines that replaced a part of the old text. Without anything in common, the same place in that part. */
  function mostSimilar(oldLine: number, first: number, offset: number, count: number) {
    const text = oldLines[oldLine]!.trim()
    let best = first + Math.min(offset, count - 1)
    let most = similarity(text, newLines[best] ?? '')
    for (let line = first; line < first + count; line += 1) {
      const found = similarity(text, newLines[line] ?? '')
      if (found > most) [best, most] = [line, found]
    }
    return best
  }
}

/** The share of two lines that is the same: one inside the other, or at their start and end. */
function similarity(text: string, row: string) {
  const other = row.trim()
  if (other.includes(text)) return text.length / (text.length + other.length || 1)
  const length = Math.min(text.length, other.length)
  let start = 0
  while (start < length && text[start] === other[start]) start += 1
  let end = 0
  while (end < length - start && text.at(-1 - end) === other.at(-1 - end)) end += 1
  return (start + end) / (text.length + other.length || 1)
}

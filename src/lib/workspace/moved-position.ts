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
        const kept = removed ? Math.min(line - from, Math.max((next?.added ? next.count : 0) - 1, 0)) : line - from
        return inLine(line, to + kept, character)
      }
      if (!added) from += count
      if (!removed) to += count
    }
    return inLine(line, to + line - from, character)
  }

  function inLine(oldLine: number, line: number, character: number) {
    const newLine = Math.min(line, newLines.length - 1)
    const [oldRow, newRow] = [oldLines[oldLine] ?? '', newLines[newLine]!]
    const rest = oldRow.slice(character)
    // For example the line was only indented.
    const fromEnd = !newRow.startsWith(oldRow.slice(0, character)) && newRow.endsWith(rest)
    return { line: newLine, character: fromEnd ? newRow.length - rest.length : Math.min(character, newRow.length) }
  }
}

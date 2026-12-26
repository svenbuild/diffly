import { parseDiffFromFile } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import {
  LARGE_EDIT_LINE_COUNT,
  LARGE_FILE_LINE_COUNT,
  buildLargeFileCss,
  characterAtColumn,
  findPageTarget,
  isLargeEdit,
  isLargeFile,
  longestShownLines,
} from './large-file-view'

const lines = (count: number) => 'x\n'.repeat(count - 1) + 'x'

describe('isLargeFile', () => {
  it('counts the lines of either side', () => {
    expect(isLargeFile(lines(LARGE_FILE_LINE_COUNT), '')).toBe(false)
    expect(isLargeFile(lines(LARGE_FILE_LINE_COUNT + 1), '')).toBe(true)
    expect(isLargeFile('', lines(LARGE_FILE_LINE_COUNT + 1))).toBe(true)
    expect(isLargeFile('x'.repeat(100_000), '')).toBe(false)
  })

  it('has a lower limit in the editor', () => {
    expect(isLargeEdit(lines(LARGE_EDIT_LINE_COUNT), '')).toBe(false)
    expect(isLargeEdit(lines(LARGE_EDIT_LINE_COUNT + 1), '')).toBe(true)
    expect(isLargeEdit('', lines(LARGE_EDIT_LINE_COUNT + 1))).toBe(true)
    expect(isLargeFile(lines(LARGE_EDIT_LINE_COUNT + 1), '')).toBe(false)
  })
})

describe('findPageTarget', () => {
  // Rows of 16 px, with two filler rows above line 10.
  const topOfLine = (line: number) => (line + (line >= 10 ? 2 : 0)) * 16

  it('moves as many lines as fit into the distance', () => {
    expect(findPageTarget(topOfLine, 100, 20, 160)).toBe(30)
    expect(findPageTarget(topOfLine, 100, 20, 175)).toBe(30)
    expect(findPageTarget(topOfLine, 100, 20, 176)).toBe(31)
    expect(findPageTarget(topOfLine, 100, 30, -160)).toBe(20)
    expect(findPageTarget(topOfLine, 100, 5, 160)).toBe(13)
    expect(findPageTarget(topOfLine, 100, 13, -160)).toBe(5)
  })

  it('stops at both ends of the file', () => {
    expect(findPageTarget(topOfLine, 100, 95, 800)).toBe(99)
    expect(findPageTarget(topOfLine, 100, 3, -800)).toBe(0)
    expect(findPageTarget(topOfLine, 1, 0, 800)).toBe(0)
  })

  it('always ends, even for a line outside the file', () => {
    expect(findPageTarget(topOfLine, 100, 105, 800)).toBe(105)
    expect(findPageTarget(topOfLine, 100, -2, -800)).toBe(-2)
  })
})

describe('characterAtColumn', () => {
  it('keeps the visual column across tabs and short lines', () => {
    expect(characterAtColumn('abcdef', 4)).toBe(4)
    expect(characterAtColumn('\t\tab', 4)).toBe(2)
    expect(characterAtColumn('ab', 4)).toBe(2)
    expect(characterAtColumn('', 4)).toBe(0)
    expect(characterAtColumn('a\tb', 1)).toBe(1)
    expect(characterAtColumn('a\tb', 2)).toBe(2)
  })

  it('never splits a character that has several code units', () => {
    expect(characterAtColumn('\u{1F600}abc', 1)).toBe(0)
    expect(characterAtColumn('\u{1F600}abc', 2)).toBe(2)
    expect(characterAtColumn('ae\u0301b', 2)).toBe(1)
  })

  it('stays fast on a very long line', () => {
    const line = 'x'.repeat(300_000)
    const started = performance.now()
    expect(characterAtColumn(line, 300_000)).toBe(300_000)
    expect(performance.now() - started).toBeLessThan(2_000)
  })
})

describe('longestShownLines', () => {
  const hidden = `${'h'.repeat(90)}\n`
  const context = 'c\n'.repeat(20)
  const fileDiff = parseDiffFromFile(
    { name: 'a.txt', contents: `${hidden}${context}old\n` },
    { name: 'a.txt', contents: `${hidden}${context}\tnew line\r\n` },
  )

  it('ignores lines in collapsed regions', () => {
    // The tab reaches the next tab stop at column 2.
    expect(longestShownLines(fileDiff, false)).toEqual({ deletions: 3, additions: 10 })
  })

  it('covers the whole file when everything is expanded', () => {
    expect(longestShownLines(fileDiff, true)).toEqual({ deletions: 90, additions: 90 })
  })

  it('reserves the width per column and for the wider side in the unified view', () => {
    const css = buildLargeFileCss(fileDiff, false)
    expect(css).toMatch(/\[data-deletions\][^{]*\{\s*min-width: calc\(3ch /)
    expect(css).toMatch(/\[data-additions\][^{]*\{\s*min-width: calc\(10ch /)
    expect(css).toMatch(/\[data-unified\][^{]*\{\s*min-width: calc\(10ch /)
  })
})

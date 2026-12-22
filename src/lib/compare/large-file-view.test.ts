import { parseDiffFromFile } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'
import {
  LARGE_FILE_LINE_COUNT,
  buildLargeFileCss,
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

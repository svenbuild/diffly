import { applyPatch } from 'diff'
import { describe, expect, it } from 'vitest'
import { buildUnifiedPatch } from './unified-patch'

function patch(leftText: string, rightText: string, context?: number) {
  return buildUnifiedPatch({
    leftLabel: 'a/file.txt',
    rightLabel: 'b/file.txt',
    leftText,
    rightText,
    context,
  })
}

describe('buildUnifiedPatch', () => {
  it('emits only the file header for identical files', () => {
    expect(patch('one\ntwo\n', 'one\ntwo\n')).toBe(
      '--- a/file.txt\n+++ b/file.txt\n',
    )
  })

  it('produces a single hunk for a one-line modification', () => {
    const result = patch('one\ntwo\nthree\n', 'one\nTWO\nthree\n', 1)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -1,3 +1,3 @@',
        ' one',
        '-two',
        '+TWO',
        ' three',
        '',
      ].join('\n'),
    )
  })

  it('orders deletions before insertions inside a changed run', () => {
    const result = patch('a\nold1\nold2\nz\n', 'a\nnew1\nz\n', 0)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,2 +2,1 @@',
        '-old1',
        '-old2',
        '+new1',
        '',
      ].join('\n'),
    )
  })

  it('uses zero-count anchors for pure insertions', () => {
    const result = patch('a\nb\n', 'a\nb\nc\n', 0)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,0 +3,1 @@',
        '+c',
        '',
      ].join('\n'),
    )
  })

  it('uses zero-count anchors for pure deletions', () => {
    const result = patch('a\nb\nc\n', 'a\nc\n', 0)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,1 +1,0 @@',
        '-b',
        '',
      ].join('\n'),
    )
  })

  it('handles empty left file as full insertion', () => {
    const result = patch('', 'a\nb\n')
    expect(result).toContain('@@ -0,0 +1,2 @@')
    expect(result).toContain('+a')
    expect(result).toContain('+b')
    expect(result).not.toContain('\n-')
  })

  it('handles empty right file as full deletion', () => {
    const result = patch('a\nb\n', '')
    expect(result).toContain('@@ -1,2 +0,0 @@')
    expect(result).toContain('-a')
    expect(result).toContain('-b')
  })

  it('splits distant changes into separate hunks', () => {
    const lines = Array.from({ length: 30 }, (_, index) => `line${index + 1}`)
    const leftText = `${lines.join('\n')}\n`
    const changed = [...lines]
    changed[0] = 'first-changed'
    changed[29] = 'last-changed'
    const result = patch(leftText, `${changed.join('\n')}\n`, 2)

    const hunkHeaders = result
      .split('\n')
      .filter((line) => line.startsWith('@@'))
    expect(hunkHeaders).toEqual(['@@ -1,3 +1,3 @@', '@@ -28,3 +28,3 @@'])
  })

  it('merges nearby changes into one hunk', () => {
    const result = patch('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n', 3)
    const hunkHeaders = result
      .split('\n')
      .filter((line) => line.startsWith('@@'))
    expect(hunkHeaders).toEqual(['@@ -1,5 +1,5 @@'])
  })

  it('marks missing trailing newline on the old side', () => {
    const result = patch('a\nb', 'a\nB\n', 0)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,1 +2,1 @@',
        '-b',
        '\\ No newline at end of file',
        '+B',
        '',
      ].join('\n'),
    )
  })

  it('marks missing trailing newline on the new side', () => {
    const result = patch('a\nb\n', 'a\nB', 0)
    expect(result).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,1 +2,1 @@',
        '-b',
        '+B',
        '\\ No newline at end of file',
        '',
      ].join('\n'),
    )
  })

  it('shows a change of only the last line break', () => {
    expect(patch('a\nb', 'a\nb\n', 0)).toBe(
      [
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,1 +2,1 @@',
        '-b',
        '\\ No newline at end of file',
        '+b',
        '',
      ].join('\n'),
    )
  })

  it('makes a patch that applies when text follows a last line without line break', () => {
    const [left, right] = ['a\nb', 'a\nb\nc\n']
    expect(applyPatch(left, patch(left, right))).toBe(right)
  })

  it('gives up on a line diff early when two large files have nothing in common', () => {
    const text = (name: string) => Array.from({ length: 20000 }, (_, index) => `${name}${index}\n`).join('')
    const start = performance.now()
    const result = patch(text('left'), text('right'))
    expect(performance.now() - start).toBeLessThan(500)
    expect(applyPatch(text('left'), result)).toBe(text('right'))
  })

  it('keeps a large addition to a large file small', () => {
    const left = Array.from({ length: 20000 }, (_, index) => `line${index}\n`).join('')
    const right = left + Array.from({ length: 2500 }, (_, index) => `new${index}\n`).join('')
    const changed = patch(left, right).split('\n').filter((line) => /^[-+](?![-+])/.test(line))
    expect(changed).toHaveLength(2500)
  })

  it('keeps carriage returns from CRLF input on patch lines', () => {
    const result = patch('one\r\ntwo\r\n', 'one\r\nTWO\r\n', 0)
    expect(result).toContain('-two\r')
    expect(result).toContain('+TWO\r')
  })

  it('falls back to a replace hunk for oversized middles but stays valid', () => {
    // 1100 x 1100 changed lines exceeds the LCS cell budget (2^20).
    const leftLines = Array.from({ length: 1100 }, (_, index) => `left${index}`)
    const rightLines = Array.from({ length: 1100 }, (_, index) => `right${index}`)
    const result = patch(`${leftLines.join('\n')}\n`, `${rightLines.join('\n')}\n`, 0)

    expect(result).toContain('@@ -1,1100 +1,1100 @@')
    expect(result.split('\n').filter((line) => line.startsWith('-'))).toHaveLength(1101)
  })
})

import { sha256 } from '../documents/document-revision'
import type { HunkFingerprint, PartialChangeSelection, ReviewChangeRange } from '../../../src/lib/review-types'

export interface ParsedHunk {
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: string[]
  fingerprint: HunkFingerprint
}

export interface ParsedSingleFilePatch {
  headers: string[]
  hunks: ParsedHunk[]
}

export function parseSingleFilePatch(patch: string): ParsedSingleFilePatch {
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const headers: string[] = []
  const hunks: ParsedHunk[] = []
  let current: Omit<ParsedHunk, 'fingerprint'> | null = null

  for (const line of lines) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
    if (match) {
      if (current) hunks.push(withFingerprint(current))
      current = {
        header: line,
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      }
      continue
    }
    if (current) {
      if (line.startsWith('diff --git ')) throw new Error('Expected a single-file patch.')
      if (line === '' && lines.indexOf(line) === lines.length - 1) continue
      if (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-') || line.startsWith('\\')) {
        current.lines.push(line)
      }
    } else {
      headers.push(line)
    }
  }
  if (current) hunks.push(withFingerprint(current))
  if (hunks.length === 0) throw new Error('Patch contains no hunks.')
  return { headers, hunks }
}

export function buildSelectedPatch(patch: string, selections: PartialChangeSelection[], direction: 'forward' | 'reverse' = 'forward') {
  const parsed = parseSingleFilePatch(patch)
  const selected = selectHunks(parsed.hunks, selections, direction)
  return [
    ...parsed.headers,
    ...selected.flatMap((hunk) => [hunkHeader(hunk), ...hunk.lines]),
    '',
  ].join('\n')
}

export function applySelectedHunks(
  contents: string,
  patch: string,
  selections: PartialChangeSelection[],
  direction: 'forward' | 'reverse',
) {
  const hunks = selectHunks(parseSingleFilePatch(patch).hunks, selections, direction)
  const removed = direction === 'forward' ? '-' : '+'
  return replaceHunks(contents, hunks, direction, (line) => line[0] !== removed)
}

export function applySelectedHunksBoth(
  contents: string,
  patch: string,
  selections: PartialChangeSelection[],
  targetSide: 'left' | 'right',
) {
  const direction = targetSide === 'left' ? 'forward' : 'reverse'
  const hunks = selectHunks(parseSingleFilePatch(patch).hunks, selections, direction)
  return replaceHunks(contents, hunks, direction, () => true)
}

/** Lines that stay keep their own line ending, new ones get that of the file. */
function replaceHunks(
  contents: string,
  hunks: ParsedHunk[],
  direction: 'forward' | 'reverse',
  isKept: (line: string) => boolean,
) {
  const eol = contents.includes('\r\n') ? '\r\n' : contents.includes('\r') ? '\r' : '\n'
  const eols: string[] = contents.match(/\r\n|\r|\n/g) ?? []
  const source = contents.split(/\r\n|\r|\n/)
  const trailing = source.at(-1) === '' && eols.length > 0
  if (trailing) source.pop()
  const added = direction === 'forward' ? '+' : '-'
  let offset = 0

  for (const hunk of hunks) {
    // With its marker for a missing last line break a hunk never matches: that change cannot be applied yet.
    const expected = hunk.lines.filter((line) => line[0] !== added).map(stripPrefix)
    const start = (direction === 'forward' ? hunk.oldStart : hunk.newStart) - 1 + offset
    if (start < 0 || !arraysEqual(source.slice(start, start + expected.length), expected)) {
      throw new Error('PATCH_DOES_NOT_APPLY')
    }
    let next = start
    const replacement = hunk.lines.flatMap((line) => {
      const own = line[0] === added ? undefined : eols[next++]
      return isKept(line) ? [{ text: stripPrefix(line), eol: own ?? eol }] : []
    })
    source.splice(start, expected.length, ...replacement.map((line) => line.text))
    eols.splice(start, expected.length, ...replacement.map((line) => line.eol))
    offset += replacement.length - expected.length
  }
  const last = source.length - 1
  return source.map((line, index) => index < last || trailing ? line + (eols[index] ?? eol) : line).join('')
}

export function fingerprintHunk(hunk: Omit<ParsedHunk, 'fingerprint'>): HunkFingerprint {
  const context = hunk.lines.filter((line) => line.startsWith(' ')).join('\n')
  const changes = hunk.lines.filter((line) => line.startsWith('+') || line.startsWith('-')).join('\n')
  return {
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    contextHash: sha256(context),
    changeHash: sha256(changes),
  }
}

function selectHunks(hunks: ParsedHunk[], selections: PartialChangeSelection[], direction: 'forward' | 'reverse' = 'forward') {
  const byFingerprint = new Map<string, Set<number> | null>()
  for (const selection of selections) {
    const key = fingerprintKey(selection.fingerprint)
    if (selection.changeIndex === undefined) {
      byFingerprint.set(key, null)
    } else if (!byFingerprint.has(key) || byFingerprint.get(key) !== null) {
      const indexes = byFingerprint.get(key) ?? new Set<number>()
      indexes?.add(selection.changeIndex)
      byFingerprint.set(key, indexes)
    }
  }
  if (byFingerprint.size === 0) throw new Error('No partial changes were selected.')

  const selected: ParsedHunk[] = []
  for (const hunk of hunks) {
    const blocks = byFingerprint.get(fingerprintKey(hunk.fingerprint))
    if (blocks === undefined) continue
    selected.push(blocks === null ? hunk : selectChangeBlocks(hunk, blocks, direction))
  }
  if (selected.length !== byFingerprint.size) throw new Error('PATCH_DOES_NOT_APPLY')
  return selected
}

function selectChangeBlocks(hunk: ParsedHunk, selected: Set<number>, direction: 'forward' | 'reverse'): ParsedHunk {
  const lines: string[] = []
  let changeIndex = -1
  let inChange = false
  for (const line of hunk.lines) {
    const changed = line.startsWith('+') || line.startsWith('-')
    if (changed && !inChange) changeIndex += 1
    if (!line.startsWith('\\')) inChange = changed
    if (!changed || selected.has(changeIndex) || line.startsWith('\\')) {
      lines.push(line)
    } else if (line.startsWith(direction === 'forward' ? '-' : '+')) {
      lines.push(` ${line.slice(1)}`)
    }
  }
  if (changeIndex < 0 || [...selected].some((index) => index < 0 || index > changeIndex)) {
    throw new Error('PATCH_DOES_NOT_APPLY')
  }
  const oldCount = lines.filter((line) => !line.startsWith('+') && !line.startsWith('\\')).length
  const newCount = lines.filter((line) => !line.startsWith('-') && !line.startsWith('\\')).length
  return { ...hunk, lines, oldCount, newCount }
}

function withFingerprint(hunk: Omit<ParsedHunk, 'fingerprint'>): ParsedHunk {
  return { ...hunk, fingerprint: fingerprintHunk(hunk) }
}

function hunkHeader(hunk: ParsedHunk) {
  const suffix = hunk.header.slice(hunk.header.indexOf('@@', 2) + 2)
  return `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${suffix}`
}

function fingerprintKey(value: HunkFingerprint) {
  return [value.oldStart, value.oldCount, value.newStart, value.newCount, value.contextHash, value.changeHash].join(':')
}

function stripPrefix(line: string) {
  return line.startsWith('\\') ? line : line.slice(1)
}

function arraysEqual(left: string[], right: string[]) {
  return left.length === right.length && left.every((line, index) => line === right[index])
}
export function changedRanges(hunk: ParsedHunk): ReviewChangeRange[] {
  const ranges: ReviewChangeRange[] = []
  let left = hunk.oldStart
  let right = hunk.newStart
  let current: ReviewChangeRange | null = null
  for (const line of hunk.lines) {
    if (line.startsWith('\\')) continue
    if (line.startsWith(' ')) {
      current = null
      left += 1
      right += 1
      continue
    }
    if (!current) {
      current = { changeIndex: ranges.length, leftStart: left, leftCount: 0, rightStart: right, rightCount: 0 }
      ranges.push(current)
    }
    if (line.startsWith('-')) { current.leftCount += 1; left += 1 }
    if (line.startsWith('+')) { current.rightCount += 1; right += 1 }
  }
  return ranges
}

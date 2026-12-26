import { parseDiffFromFile, processFile, type DiffLineAnnotation, type FileDiffMetadata } from '@pierre/diffs'
import { createTwoFilesPatch } from 'diff'
import { describe, expect, it } from 'vitest'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import { placeDrafts } from './draft-position'

type Box = DiffLineAnnotation<DifflyCommentAnnotation>
const settings = { expandUnchanged: false, collapsedContextThreshold: 3 }
const old = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`)
const changed = (edits: Record<number, string>) => old.map((line, index) => edits[index + 1] ?? line)
const text = (lines: string[]) => lines.map((line) => `${line}\n`).join('')
const patch = (lines: string[]) => processFile(`diff --git a/a.ts b/a.ts\n${createTwoFilesPatch('a/a.ts', 'b/a.ts', text(old), text(lines), '', '', { context: 3 }).replace(/^=+\n/, '')}`, { isGitDiff: true })!
const whole = (lines: string[], before = old) => parseDiffFromFile({ name: 'a.ts', contents: text(before) }, { name: 'a.ts', contents: text(lines) })
const box = (lineNumber: number, metadata: Partial<DifflyCommentAnnotation> = {}): Box => ({
  side: 'additions', lineNumber, metadata: { id: `box ${lineNumber}`, text: 'typed', draft: true, entryId: 'a', ...metadata },
})
const place = (boxes: Box[], diff: FileDiffMetadata, revision: string, folds = settings) => placeDrafts(boxes, diff, revision, folds)
/** As after a restart, with only what is stored. */
const restored = ({ metadata: { draftKey, anchor } }: Box) => box(Number(draftKey!.split(':')[2]), { draftKey, anchor, restored: true })

describe('a box that is not sent yet', () => {
  const first = changed({ 40: 'new 40' })
  const added = [...Array.from({ length: 12 }, (_, index) => `top ${index}`), ...first]

  it('follows its line and comes back, also after a restart', () => {
    const typed = box(40)
    place([typed], patch(first), '1')
    expect(typed.lineNumber).toBe(40)
    for (const item of [typed, restored(typed)]) {
      place([item], patch(added), '2')
      expect([item.lineNumber, item.metadata.notice, item.metadata.draftKey]).toEqual([52, '', 'inline:additions:40:a'])
      place([item], patch(first), '1')
      expect([item.lineNumber, item.metadata.notice]).toEqual([40, ''])
    }
  })

  it('stays in sight and says so when its line cannot be found for certain', () => {
    // The line itself changed, a line beside it changed, the change is gone from the diff, and the same lines twice.
    const block = first.slice(33, 46)
    for (const [lines, line] of [
      [changed({ 40: 'newer 40' }), 40],
      [['top', ...changed({ 40: 'new 40', 41: 'new 41' })], 41],
      [changed({ 20: 'new 20' }), 23],
      [[...first, ...block], 40],
    ] as const) {
      const typed = box(40)
      place([typed], patch(first), '1')
      place([typed], patch([...lines]), '2')
      expect(typed.lineNumber).toBe(line)
      expect(typed.metadata.notice).toContain('It was for line 40: “new 40”')
      expect(restored(typed).metadata.anchor).toEqual({ revision: '1', lines: ['line 37', 'line 38', 'line 39', 'new 40', 'line 41', 'line 42', 'line 43'] })
    }
  })

  it('stays at a line that exists twice while the file is the same', () => {
    const twice = [...first, ...first.slice(33, 46)]
    const typed = box(40)
    place([typed], patch(twice), '1')
    const again = restored(typed)
    place([again], patch(twice), '1')
    expect([again.lineNumber, again.metadata.notice]).toEqual([40, ''])
  })

  it('goes to the old side when the new file is gone', () => {
    const typed = box(40)
    place([typed], patch(first), '1')
    place([typed], patch([]), '2')
    expect([typed.side, typed.metadata.notice]).toEqual(['deletions', expect.stringContaining('line 40')])
    place([typed], patch(first), '1')
    expect([typed.side, typed.lineNumber, typed.metadata.notice]).toEqual(['additions', 40, ''])
  })

  it('does not take the storage of a box that has moved away from the same line', () => {
    const typed = box(40)
    place([typed], patch(first), '1')
    place([typed], patch(added), '2')
    const second = box(40)
    place([typed, second], patch(added), '2')
    expect(second.metadata.draftKey).toBe('inline:additions:040:a')
  })

  it('from an older version stays at its number, or in sight', () => {
    const [there, gone] = [40, 5].map((line) => box(line, { draftKey: `inline:additions:${line}:a`, restored: true }))
    place([there!, gone!], patch(first), '1')
    expect([there!.lineNumber, there!.metadata.notice]).toEqual([40, ''])
    expect([gone!.lineNumber, gone!.metadata.notice]).toEqual([37, expect.stringContaining('line 5.')])
  })

  it('keeps its place in the folded part of a whole file until the file changes', () => {
    const [folded, unfolded] = [box(10), box(10)]
    place([folded], whole(first), '1')
    expect([folded.lineNumber, folded.metadata.notice]).toEqual([10, undefined])
    place([folded], whole(added), '2')
    expect([folded.lineNumber, folded.metadata.notice]).toEqual([16, expect.stringContaining('line 10: “line 10”')])
    const all = { ...settings, expandUnchanged: true }
    place([unfolded], whole(first), '1', all)
    place([unfolded], whole(added), '2', all)
    expect([unfolded.lineNumber, unfolded.metadata.notice]).toEqual([22, ''])
  })

  it('is not sure of a line whose copy is folded', () => {
    const block = first.slice(36, 43)
    const before = [...old.slice(0, 50), ...block, ...old.slice(50)]
    const typed = box(40)
    place([typed], whole([...before.slice(0, 36), ...block, ...before.slice(43)], before), '1')
    // Its line is gone, one copy was added at the end, and one was there all the time.
    place([typed], whole([...before.slice(0, 39), ...before.slice(40), ...old.slice(0, 20), ...block], before), '2')
    expect([typed.lineNumber, typed.metadata.notice]).toEqual([40, expect.stringContaining('line 40: “new 40”')])
  })

  it('goes to its line when the folded lines are opened, and leaves it again', () => {
    const typed = box(10)
    place([typed], whole(first), '1')
    place([typed], whole(added), '2')
    expect(typed.metadata.notice).not.toBe('')
    const all = { ...settings, expandUnchanged: true }
    place([typed], whole(added), '2', all)
    expect([typed.lineNumber, typed.metadata.notice]).toEqual([22, ''])
    place([typed], whole(added), '2')
    expect([typed.lineNumber, typed.metadata.notice]).toEqual([16, expect.stringContaining('line 10')])
  })

  it('stays near its old place when its text is found more than once', () => {
    const lines = old.map((_, index) => [40, 58].includes(index + 1) ? '}' : `line ${index + 1}`)
    const typed = box(40)
    place([typed], whole(lines), '1')
    lines[38] = 'new 39'
    lines[39] = 'new 40'
    lines[4] = '}'
    place([typed], whole(lines), '2')
    expect(typed.lineNumber).toBe(40)
  })

  it('leaves sent comments and buttons alone', () => {
    const [sent, buttons] = [box(40, { draft: false, threadId: 't' }), box(40, { draft: undefined, text: '' })]
    place([sent, buttons], patch(added), '2')
    expect([sent, buttons].map((item) => [item.lineNumber, item.metadata.draftKey])).toEqual([[40, undefined], [40, undefined]])
  })
})

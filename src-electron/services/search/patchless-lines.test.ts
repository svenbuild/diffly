import { parseDiffFromFile } from '@pierre/diffs'
import { expect, it, vi } from 'vitest'
import type { DiffSessionService } from '../diff/diff-session-service'
import { createPatchlessLines, lineMarkSteps } from './patchless-lines'

function lineMarks(leftText: string, rightText: string) {
  const steps = lineMarkSteps({ leftText, rightText })
  while (true) {
    const step = steps.next()
    if (step.done) return { left: [...step.value!.left.slice(1)], right: [...step.value!.right.slice(1)] }
  }
}

/** 1 for changed and 2 for context lines, read from the diff that the view shows. */
function viewerMarks(left: string, right: string) {
  const diff = parseDiffFromFile({ name: 'a', contents: left }, { name: 'a', contents: right })
  const marks = { left: diff.deletionLines.map(() => 0), right: diff.additionLines.map(() => 0) }
  for (const content of diff.hunks.flatMap((hunk) => hunk.hunkContent)) {
    const [mark, deletions, additions] = content.type === 'context'
      ? [2, content.lines, content.lines] : [1, content.deletions, content.additions]
    marks.left.fill(mark, content.deletionLineIndex, content.deletionLineIndex + deletions)
    marks.right.fill(mark, content.additionLineIndex, content.additionLineIndex + additions)
  }
  return marks
}

/**
 * Of several equal blank lines, the view picks another one as the changed one, also in a patch
 * from Git. So only the number of blank lines of each kind is compared.
 */
function expectSameLines(left: string, right: string) {
  const describeMarks = (marks: ReturnType<typeof lineMarks>) => (['left', 'right'] as const).map((side) => {
    const lines = (side === 'left' ? left : right).split('\n')
    const isBlank = (index: number) => lines[index]!.trim() === ''
    return {
      lines: marks[side].map((mark, index) => isBlank(index) ? null : mark),
      blankLines: marks[side].filter((_, index) => isBlank(index)).sort(),
    }
  })
  expect(describeMarks(lineMarks(left, right)), JSON.stringify({ left, right }))
    .toEqual(describeMarks(viewerMarks(left, right)))
}

it.each([
  ['', 'a'], ['a', ''], ['a', 'a\n'], ['a\r\nb\r\n', 'a\nb\r\n'], ['a\nb', 'a\nb\n'], ['a\r\n', 'a'], ['a\n\n', 'a\n'],
  ['a\r\nb\r\n', 'a\nb\n'],
])('marks the lines of the diff view for %j and %j', (left, right) => {
  expectSameLines(left, right)
})

it('marks the lines of the diff view for random texts with LF, CRLF and no final newline', () => {
  let state = 1
  // A fixed series, so that a failure can be repeated.
  const random = (limit: number) => (state = (state * 48_271) % 2_147_483_647) % limit
  for (let round = 0; round < 2000; round += 1) {
    const vocabulary = 2 + random(40)
    const crlf = random(5)
    const line = () => `${random(vocabulary) || ''}${random(4) < crlf ? '\r\n' : '\n'}`
    const text = () => Array.from({ length: random(60) }, line).join('') + (random(2) ? 'end' : '')
    const left = text()
    const right = random(4) ? left.replace(/1/g, () => ['1', 'x', '1\n', ''][random(4)]!) : text()
    if (left !== right) expectSameLines(left, right)
  }
})

// The faked clock stays in the module, so this is the last test of the file.
it('finds the same however slow the clock makes the PC look', async () => {
  const leftText = 'one\ntwo\nsame\n'.repeat(50)
  const rightText = 'one\nchanged\nsame\n'.repeat(50)
  const sessions = {
    openEntryForSearch: async () => ({ text: { leftText, rightText } }),
    getProviderEntry: () => ({ kind: 'localDirectory' }),
  } as unknown as DiffSessionService
  let time = 0
  const clocks = [vi.spyOn(Date, 'now'), vi.spyOn(performance, 'now')]
  for (const clock of clocks) clock.mockImplementation(() => (time += 5000))
  try {
    const document = { entryId: 'e', path: 'a', side: 'right', target: {} } as Parameters<ReturnType<typeof createPatchlessLines>['find']>[0]
    const lines = await createPatchlessLines(sessions, 's', [document], () => false).find(document, rightText)
    const numbers = Array.from({ length: 150 }, (_, index) => index + 1)
    expect(numbers.filter((line) => lines!.right.changed.has(line))).toEqual(numbers.filter((line) => line % 3 === 2))
  } finally {
    for (const clock of clocks) clock.mockRestore()
  }
})

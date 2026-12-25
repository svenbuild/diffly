import { createTwoFilesPatch, diffLines, lineDiff } from 'diff'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { continueStepSearch, diffLineTokens, installFastLineDiff, startStepSearch } from './fast-line-diff'

const target = lineDiff as unknown as { diffWithOptionsObj: typeof original }
const original = (lineDiff as unknown as {
  diffWithOptionsObj: (oldLines: string[], newLines: string[], options: object, callback?: unknown) => unknown
}).diffWithOptionsObj

function originalChanges(oldLines: string[], newLines: string[]) {
  return original.call(lineDiff, oldLines, newLines, {})
}

/** mulberry32 */
function createRandom(seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

describe('diffLineTokens', () => {
  it.each([
    [[], []],
    [[], ['a\n']],
    [['a\n'], []],
    [['a\n'], ['a\n']],
    [['a\n'], ['b\n']],
    [['a\n', 'b\n'], ['b\n', 'a\n']],
    [['a\n', 'b\n', 'c'], ['a\n', 'b\n', 'c\n']],
  ])('matches the original for %j and %j', (oldLines, newLines) => {
    expect(diffLineTokens(oldLines, newLines)).toEqual(originalChanges(oldLines, newLines))
  })

  it('matches the original for every pair of short sequences', () => {
    const sequences: string[][] = [[]]
    for (let length = 1, previous: string[][] = [[]]; length <= 4; length += 1) {
      previous = previous.flatMap((sequence) => ['a', 'b', 'c'].map((line) => [...sequence, line]))
      sequences.push(...previous)
    }
    for (const oldLines of sequences) {
      for (const newLines of sequences) {
        const actual = diffLineTokens(oldLines, newLines)
        const expected = originalChanges(oldLines, newLines)
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          expect({ oldLines, newLines, actual }).toEqual({ oldLines, newLines, actual: expected })
        }
      }
    }
  })

  it('matches the original for random texts of any similarity', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const random = createRandom(seed)
      const vocabulary = 2 + Math.floor(random() * 60)
      const line = () => `line ${Math.floor(random() * vocabulary)}\n`
      const oldLines = Array.from({ length: Math.floor(random() * 300) }, line)
      const changeRatio = random()
      const newLines = random() < 0.2
        ? Array.from({ length: Math.floor(random() * 300) }, line)
        : oldLines.flatMap((entry) => {
            if (random() > changeRatio) return [entry]
            const action = random()
            return action < 0.3 ? [] : action < 0.6 ? [entry, line()] : [line()]
          })
      expect(diffLineTokens(oldLines, newLines)).toEqual(originalChanges(oldLines, newLines))
    }
  })
})

it('finds the same steps when it pauses after every row', () => {
  const random = createRandom(7)
  const ids = () => Int32Array.from({ length: 200 }, () => Math.floor(random() * 20))
  const [oldIds, newIds] = [ids(), ids()]
  const now = vi.spyOn(Date, 'now')
  try {
    const search = startStepSearch(oldIds, newIds)
    let pauses = 0
    let steps: ReturnType<typeof continueStepSearch>
    do {
      now.mockReturnValueOnce(0).mockReturnValue(2)
      steps = continueStepSearch(search, 1)
      pauses += 1
    } while (!steps)
    now.mockReturnValue(0)
    expect(pauses).toBeGreaterThan(50)
    expect(steps).toEqual(continueStepSearch(startStepSearch(oldIds, newIds), 1))
  } finally {
    now.mockRestore()
  }
})

describe('installFastLineDiff', () => {
  beforeAll(installFastLineDiff)
  afterAll(() => { target.diffWithOptionsObj = original })

  it('keeps patches byte for byte, with every kind of line ending', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const random = createRandom(seed)
      const ending = () => ['\n', '\r\n', '\n', '\n'][Math.floor(random() * 4)]
      const text = () => Array.from(
        { length: Math.floor(random() * 80) },
        () => `value ${Math.floor(random() * 20)}${ending()}`,
      ).join('') + (random() < 0.5 ? 'last line without newline' : '')
      const oldText = text()
      const newText = random() < 0.5 ? text() : oldText.replace(/value 1\d/g, 'edited')
      const fast = createTwoFilesPatch('a', 'b', oldText, newText)
      target.diffWithOptionsObj = original
      const slow = createTwoFilesPatch('a', 'b', oldText, newText)
      installFastLineDiff()
      expect(fast).toBe(slow)
    }
  })

  it('leaves options it does not support to the original', () => {
    expect(diffLines('a  \nb\n', 'a\nb\n', { ignoreWhitespace: true })).toEqual([
      expect.objectContaining({ count: 2, added: false, removed: false }),
    ])
    expect(diffLines('a\n', 'b\n', { maxEditLength: 1 })).toBeUndefined()
  })

  it('gives up after the timeout like the original', () => {
    const text = (prefix: string) => Array.from({ length: 20_000 }, (_, index) => `${prefix}${index}\n`).join('')
    expect(diffLines(text('a'), text('b'), { timeout: 20 })).toBeUndefined()
    expect(createTwoFilesPatch('a', 'b', text('a'), text('b'), undefined, undefined, { timeout: 20 })).toBeUndefined()
    expect(diffLines('a\n', 'b\n', { timeout: 1000 })).toHaveLength(2)
  })
})

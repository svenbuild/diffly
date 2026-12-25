import { describe, expect, it, vi } from 'vitest'
import { addColors, warmUp } from './editor-colors'

vi.mock('@pierre/diffs/worker/worker.js?worker', () => ({ default: class {} }))

const row = (value: string) => ({ type: 'text' as const, value })

describe('addColors', () => {
  it('colors only the lines that were not typed since, also after they moved', () => {
    const [first, second, third] = [row('first'), row('second'), row('third')]
    const typed = row('typed')
    const plainRows = new Map([first, second, third].map((line, index) => [line, index]))
    const shown = { deletionLines: [row('old')], additionLines: [first, typed, third] }
    const newLine = row('new line')
    shown.additionLines.splice(1, 0, newLine)

    const colored = {
      deletionLines: [row('old, colored')],
      additionLines: [row('first, colored'), row('second, colored'), row('third, colored')],
    }
    addColors(shown, colored, plainRows)

    expect(shown.deletionLines).toEqual([row('old, colored')])
    expect(shown.additionLines).toEqual([row('first, colored'), newLine, typed, row('third, colored')])
  })
})

describe('warmUp', () => {
  it('skips lines that the editor does not color either', () => {
    vi.stubGlobal('requestIdleCallback', (run: (deadline: { timeRemaining(): number }) => void) => run({ timeRemaining: () => 50 }))
    const codeToTokensBase = vi.fn()
    const [diff, options, highlighter] = [
      { additionLines: ['x'.repeat(260_000), 'short', '', 'y'.repeat(1001)], lang: 'typescript' }, { theme: 'dark-plus' }, { codeToTokensBase },
    ] as unknown as Parameters<typeof warmUp>
    warmUp(diff, options, highlighter, () => false)
    vi.unstubAllGlobals()
    expect(codeToTokensBase.mock.calls.map(([line]) => line)).toEqual(['short'])
  })
})

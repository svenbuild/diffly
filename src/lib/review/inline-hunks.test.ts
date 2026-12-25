import { describe, expect, it } from 'vitest'
import { changeAnchor } from './inline-hunks'

describe('changeAnchor', () => {
  const added = { changeIndex: 0, leftStart: 5, leftCount: 1, rightStart: 7, rightCount: 2 }
  const deleted = { changeIndex: 0, leftStart: 5, leftCount: 2, rightStart: 7, rightCount: 0 }

  it('puts the actions on the last added line, or else on the last deleted one', () => {
    expect(changeAnchor(added, false)).toEqual({ side: 'additions', lineNumber: 8 })
    expect(changeAnchor(deleted, false)).toEqual({ side: 'deletions', lineNumber: 6 })
  })

  it('uses the line above a deletion when left lines count in the staged version', () => {
    expect(changeAnchor(added, true)).toEqual({ side: 'additions', lineNumber: 8 })
    expect(changeAnchor(deleted, true)).toEqual({ side: 'additions', lineNumber: 6 })
    expect(changeAnchor({ ...deleted, rightStart: 1 }, true)).toEqual({ side: 'additions', lineNumber: 1 })
    // The file is empty or gone, so the right side has no line.
    expect(changeAnchor({ ...deleted, rightStart: 0 }, true)).toEqual({ side: 'deletions', lineNumber: 6 })
  })
})

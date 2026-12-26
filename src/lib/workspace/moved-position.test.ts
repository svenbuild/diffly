import { describe, expect, it } from 'vitest'
import { movedPosition } from './moved-position'

const before = 'one\ntwo\nthree\nfour\nfive\n'
/** The place in `before` that `|` marks, marked in `after`. */
const move = (marked: string, after: string) => {
  const rows = marked.split('|')[0]!.split('\n')
  const { line, character } = movedPosition(marked.replace('|', ''), after)({ line: rows.length - 1, character: rows.at(-1)!.length })
  return after.split(/\r?\n/).map((row, index) => index === line ? `${row.slice(0, character)}|${row.slice(character)}` : row).join('\n')
}

describe('movedPosition', () => {
  const marked = before.replace('three', 'th|ree')

  it('stays in its line when lines are added, removed or changed elsewhere', () => {
    expect(move(marked, before)).toBe(marked)
    expect(move(marked, `zero\n${before}six\n`)).toBe(`zero\n${marked}six\n`)
    expect(move(marked, before.replace('one\n', '').replace('five', '5'))).toBe(marked.replace('one\n', '').replace('five', '5'))
    expect(move(marked, before.replaceAll('\n', '\r\n'))).toBe(marked)
  })

  it('stays at the same text when its line is indented or ends differently', () => {
    expect(move(marked, before.replace('three', '    three'))).toBe(marked.replace('th|ree', '    th|ree'))
    expect(move(marked, before.replace('three', 'three,'))).toBe(marked.replace('th|ree', 'th|ree,'))
    expect(move(before.replace('three', 'three|'), before.replace('three', '"three"'))).toBe(before.replace('three', '"three"|'))
  })

  it('stays at its line when that is changed and others are added beside it', () => {
    expect(move(marked, before.replace('three', '// about three\nthree, more'))).toBe(marked.replace('th|ree', '// about three\nth|ree, more'))
    expect(move(marked, before.replace('three', '// new\n// new too\n"three", more'))).toBe(marked.replace('th|ree', '// new\n// new too\n"th|ree", more'))
    expect(move(marked, before.replace('three', '// new\nthrew\n// new too'))).toBe(marked.replace('th|ree', '// new\nth|rew\n// new too'))
  })

  it('goes to the nearest place when its line is gone', () => {
    expect(move(marked, before.replace('three\n', ''))).toBe(before.replace('three\nfour', 'fo|ur'))
    expect(move(marked, before.replace('two\nthree\nfour\n', 'x\ny\nz\n'))).toBe('one\nx\ny|\nz\nfive\n')
    expect(move(before + '|', 'one')).toBe('|one')
    expect(move(marked, '')).toBe('|')
  })
})

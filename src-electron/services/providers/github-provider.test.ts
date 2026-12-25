import { describe, expect, it } from 'vitest'
import { reconstructPatchText } from './github-provider'

const NO_NEWLINE = '\\ No newline at end of file'
const sides = (...lines: string[]) => {
  const { left, right } = reconstructPatchText(['@@ -1 +1 @@', ...lines].join('\n'))!
  return [left, right]
}

describe('reconstructPatchText', () => {
  it('ends every line of the file, so that lines added or removed behind one do not change it', () => {
    expect(sides(' context', '+added')).toEqual(['@@ -1 +1 @@\ncontext\n', '@@ -1 +1 @@\ncontext\nadded\n'])
    expect(sides(' context', '-removed')).toEqual(['@@ -1 +1 @@\ncontext\nremoved\n', '@@ -1 +1 @@\ncontext\n'])
  })

  it('leaves out a last line end that the file does not have', () => {
    expect(sides(' context', NO_NEWLINE)).toEqual(['@@ -1 +1 @@\ncontext', '@@ -1 +1 @@\ncontext'])
    expect(sides('-old', NO_NEWLINE, '+new')).toEqual(['@@ -1 +1 @@\nold', '@@ -1 +1 @@\nnew\n'])
    expect(sides('-old', '+new', NO_NEWLINE)).toEqual(['@@ -1 +1 @@\nold\n', '@@ -1 +1 @@\nnew'])
  })
})

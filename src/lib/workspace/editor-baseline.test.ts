import { describe, expect, it } from 'vitest'
import type { TextDiffPayload } from '../types'
import { editorBaseline } from './editor-baseline'

const text = (leftText: string, patchText: string) => ({ leftText, patchText }) as TextDiffPayload
const converted = '@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n'
const real = '@@ -1,2 +1,2 @@\n-one\n-two\n+one\r\n+TWO\r\n'

describe('editorBaseline', () => {
  it('uses the line endings on disk when Git converts them', () => {
    expect(editorBaseline(text('one\ntwo\n', converted), 'one\r\nTWO\r\n', true)).toBe('one\r\ntwo\r\n')
  })

  it('keeps a real change of the line endings', () => {
    expect(editorBaseline(text('one\ntwo\n', real), 'one\r\nTWO\r\n', true)).toBe('one\ntwo\n')
    expect(editorBaseline(text('one\ntwo\n', converted), 'one\r\nTWO\r\n', false)).toBe('one\ntwo\n')
  })

  it('leaves a file with mixed line endings alone', () => {
    expect(editorBaseline(text('one\ntwo\n', converted), 'one\r\nTWO\n', true)).toBe('one\ntwo\n')
  })

  it('leaves equal line endings alone', () => {
    expect(editorBaseline(text('one\ntwo\n', converted), 'one\nTWO\n', true)).toBe('one\ntwo\n')
  })
})

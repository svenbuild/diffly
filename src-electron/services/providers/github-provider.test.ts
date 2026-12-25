import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CompareOptions, DiffSource } from '../../../src/lib/types'
import { GithubProvider, reconstructPatchText } from './github-provider'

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

describe('GithubProvider', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('shows a new version whose text has the same length', async () => {
    const provider = new GithubProvider()
    const options: CompareOptions = { ignoreWhitespace: false, ignoreCase: false }
    const source: DiffSource = {
      kind: 'githubPullRequest', owner: 'o', repo: 'r', pullNumber: 7, url: 'https://github.com/o/r/pull/7',
    }
    const load = async (value: number) => {
      vi.stubGlobal('fetch', async () => new Response([
        'diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -1 +1 @@', '-timeout = 0', `+timeout = ${value}`, '',
      ].join('\n')))
      const session = await provider.create(source, options)
      const { text } = await provider.openEntry({ source, options, ...session }, session.entries[0]!.id, options)
      return text!
    }
    const first = await load(1)
    const second = await load(2)
    expect(second.rightText).toContain('timeout = 2')
    // The window keeps the parsed diff and its colors under these keys.
    expect(second.rightCacheKey).not.toBe(first.rightCacheKey)
    expect(second.leftCacheKey).toBe(first.leftCacheKey)
  })
})

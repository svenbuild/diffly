import { afterEach, expect, it, vi } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import { GithubProvider } from './github-provider'

const OPTIONS = { ignoreWhitespace: false, ignoreCase: false }
const SOURCE = {
  kind: 'githubPullRequest', owner: 'owner', repo: 'repo', pullNumber: 1,
  url: 'https://github.com/owner/repo/pull/1',
} as DiffSource

afterEach(() => vi.unstubAllGlobals())

it('shows the new text after a push of the same length', async () => {
  let added = 'first'
  vi.stubGlobal('fetch', async () => new Response(
    `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+${added}\n`,
  ))
  const provider = new GithubProvider()
  const open = async () => {
    const data = await provider.create(SOURCE, OPTIONS)
    const session = { id: 's', source: SOURCE, options: OPTIONS, ...data } as unknown as Parameters<typeof provider.openEntry>[0]
    return (await provider.openEntry(session, data.entries[0]!.id, OPTIONS)).text!
  }

  const before = await open()
  added = 'other'
  const after = await open()

  expect(before.rightText).toContain('first')
  expect(after.rightText).toContain('other')
  expect(after.rightCacheKey).not.toBe(before.rightCacheKey)
  expect(after.leftCacheKey).toBe(before.leftCacheKey)
})

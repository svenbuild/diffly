import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchGithubRawDiff } from './github-service'

afterEach(() => vi.unstubAllGlobals())

async function filesOf(...lines: string[]) {
  vi.stubGlobal('fetch', async () => new Response(`${lines.join('\n')}\n`))
  const diff = await fetchGithubRawDiff({
    kind: 'githubPullRequest', url: 'https://github.com/o/r/pull/1', owner: 'o', repo: 'r', pullNumber: 1,
  })
  return diff.files.map(({ filename, previousFilename, status }) => ({ filename, previousFilename, status }))
}

// The header lines are what `git diff` prints for these names.
describe('file names in a GitHub diff', () => {
  it('reads plain names', async () => {
    expect(await filesOf('diff --git a/src/file.ts b/src/file.ts', '@@ -1 +1 @@', '-x', '+y')).toEqual([
      { filename: 'src/file.ts', previousFilename: undefined, status: 'modified' },
    ])
  })

  it('keeps spaces in names', async () => {
    expect(await filesOf('diff --git a/a dir/my file.ts b/a dir/my file.ts', '@@ -1 +1 @@', '-x', '+y')).toEqual([
      { filename: 'a dir/my file.ts', previousFilename: undefined, status: 'modified' },
    ])
  })

  it('reads quoted names with letters outside ASCII', async () => {
    expect(await filesOf(
      String.raw`diff --git "a/\303\274.ts" "b/\303\274.ts"`, '@@ -1 +1 @@', '-x', '+y',
    )).toEqual([{ filename: 'ü.ts', previousFilename: undefined, status: 'modified' }])
  })

  it('reads both names of a renamed file', async () => {
    expect(await filesOf(
      String.raw`diff --git a/b b.ts "b/\303\274 b.ts"`,
      'similarity index 100%',
      'rename from b b.ts',
      String.raw`rename to "\303\274 b.ts"`,
    )).toEqual([{ filename: 'ü b.ts', previousFilename: 'b b.ts', status: 'renamed' }])
  })
})

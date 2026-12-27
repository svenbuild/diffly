import { unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  afterEach,
  describe,
  expect,
  it,
} from 'vitest'
import type {
  DiffEntry,
  DiffSource,
  GitWorkingTreeReviewCapabilities,
  GitWorkingTreeScope,
} from '../../../src/lib/types'
import { MAX_TEXT_BYTES } from '../file-diff'
import { disposeAllGitObjectStores } from '../git/git-object-store'
import { commitFile, createRepo, git } from '../git/test-repository'
import { GitProvider } from './git-provider'

describe('GitProvider working tree entries', () => {
  afterEach(disposeAllGitObjectStores)

  it('returns empty entries for a clean repository', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'baseline\n')

    const entries = await createEntries(repoPath)

    expect(entries).toEqual([])
  })

  it.each([['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always']])('reads the changes with the Git setting %s', async (name, value) => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'baseline\n')
    await git(repoPath, ['config', name, value])
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')

    const entry = findEntry(await createEntries(repoPath), 'unstaged', 'tracked.txt')

    expect(entry?.diffPatchText).toContain('--- a/tracked.txt\n+++ b/tracked.txt\n@@ -1 +1 @@\n-baseline\n+changed\n')
  })

  it('returns untracked entries with their capabilities in a repository without HEAD', async () => {
    const repoPath = await createRepo()
    await writeFile(join(repoPath, 'new.txt'), 'new\n')

    const entries = await createEntries(repoPath)

    expect(findEntry(entries, 'all', 'new.txt')?.status).toBe('untracked')
    expect(findEntry(entries, 'untracked', 'new.txt')?.status).toBe('untracked')
    expectCapabilities(findEntry(entries, 'all', 'new.txt'), {
      stage: true,
      unstage: false,
      discard: true,
    })
    expectCapabilities(findEntry(entries, 'untracked', 'new.txt'), {
      stage: true,
      unstage: false,
      discard: true,
    })
  })

  it('lists a staged and unstaged file once per scope, each with its own capabilities', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'both.txt', 'baseline\n')
    await writeFile(join(repoPath, 'both.txt'), 'staged\n')
    await git(repoPath, ['add', 'both.txt'])
    await writeFile(join(repoPath, 'both.txt'), 'unstaged\n')

    const entries = await createEntries(repoPath)

    expect(entries.map((entry) => `${entry.scope} ${entry.path}`).sort())
      .toEqual(['all both.txt', 'staged both.txt', 'unstaged both.txt'])
    expectCapabilities(findEntry(entries, 'all', 'both.txt'), {
      stage: true,
      unstage: true,
      discard: true,
    })
    expectCapabilities(findEntry(entries, 'staged', 'both.txt'), {
      stage: false,
      unstage: true,
      discard: false,
    })
    expectCapabilities(findEntry(entries, 'unstaged', 'both.txt'), {
      stage: true,
      unstage: false,
      discard: true,
    })
  })

  it('does not expose mutating capabilities for conflicted entries', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'conflict.txt', 'base\n')
    await git(repoPath, ['checkout', '-b', 'feature'])
    await writeFile(join(repoPath, 'conflict.txt'), 'feature\n')
    await git(repoPath, ['add', 'conflict.txt'])
    await git(repoPath, ['commit', '-m', 'Feature change'])
    await git(repoPath, ['checkout', 'main'])
    await writeFile(join(repoPath, 'conflict.txt'), 'main\n')
    await git(repoPath, ['add', 'conflict.txt'])
    await git(repoPath, ['commit', '-m', 'Main change'])
    await gitAllowFailure(repoPath, ['merge', 'feature'])

    const entries = await createEntries(repoPath)

    expectCapabilities(findEntry(entries, 'all', 'conflict.txt'), {
      stage: false,
      unstage: false,
      discard: false,
    })
  })

  it('maps staged, unstaged, and untracked entries to their scopes and all, with their capabilities', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'baseline\n')

    await writeFile(join(repoPath, 'staged file.txt'), 'staged\n')
    await writeFile(join(repoPath, 'überblick.txt'), 'staged\n')
    await git(repoPath, ['add', 'staged file.txt', 'überblick.txt'])
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')
    await writeFile(join(repoPath, 'untracked.txt'), 'untracked\n')

    const entries = await createEntries(repoPath)

    expect(findEntry(entries, 'staged', 'staged file.txt')?.status).toBe('added')
    expect(findEntry(entries, 'staged', 'überblick.txt')?.status).toBe('added')
    expect(findEntry(entries, 'all', 'staged file.txt')?.status).toBe('added')
    expect(findEntry(entries, 'unstaged', 'tracked.txt')?.status).toBe('modified')
    expect(findEntry(entries, 'all', 'tracked.txt')?.status).toBe('modified')
    expect(findEntry(entries, 'untracked', 'untracked.txt')?.status).toBe('untracked')
    expect(findEntry(entries, 'all', 'untracked.txt')?.status).toBe('untracked')
    expectCapabilities(findEntry(entries, 'all', 'staged file.txt'), {
      stage: false,
      unstage: true,
      discard: false,
    })
    expectCapabilities(findEntry(entries, 'staged', 'staged file.txt'), {
      stage: false,
      unstage: true,
      discard: false,
    })
    expectCapabilities(findEntry(entries, 'all', 'tracked.txt'), {
      stage: true,
      unstage: false,
      discard: true,
    })
    expectCapabilities(findEntry(entries, 'unstaged', 'tracked.txt'), {
      stage: true,
      unstage: false,
      discard: true,
    })
  })

  it('attaches scope patch text to tracked working tree entries', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'worktree\n')

    const entries = await createEntries(repoPath)
    const allEntry = findEntry(entries, 'all', 'tracked.txt')
    const unstagedEntry = findEntry(entries, 'unstaged', 'tracked.txt')

    expect(allEntry?.diffPatchText).toContain('diff --git a/tracked.txt b/tracked.txt')
    expect(allEntry?.diffPatchText).toContain('-base')
    expect(allEntry?.diffPatchText).toContain('+worktree')
    expect(allEntry?.diffPatchCacheKey).toContain('git-working-tree-patch')
    expect(unstagedEntry?.diffPatchText).toContain('diff --git a/tracked.txt b/tracked.txt')
  })

  it('changes the patch cache keys when an edit keeps the patch length', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'edit-1\n')
    const beforeEntry = findEntry(await createEntries(repoPath), 'all', 'tracked.txt')
    const beforeDiff = await openEntry(repoPath, 'all', 'tracked.txt')

    await writeFile(join(repoPath, 'tracked.txt'), 'edit-2\n')
    const afterEntry = findEntry(await createEntries(repoPath), 'all', 'tracked.txt')
    const afterDiff = await openEntry(repoPath, 'all', 'tracked.txt')

    expect(afterEntry?.diffPatchText).toHaveLength(beforeEntry!.diffPatchText!.length)
    expect(afterEntry?.diffPatchCacheKey).not.toBe(beforeEntry?.diffPatchCacheKey)
    expect(afterDiff.text?.patchText).toHaveLength(beforeDiff.text!.patchText!.length)
    expect(afterDiff.text?.patchCacheKey).not.toBe(beforeDiff.text?.patchCacheKey)
  })

  it('leaves fast snapshot sizes unset before entries are opened', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'deleted.txt', 'delete me\n')
    await commitFile(repoPath, 'modified.txt', 'before\n')

    await unlink(join(repoPath, 'deleted.txt'))
    await writeFile(join(repoPath, 'modified.txt'), 'after\n')
    await writeFile(join(repoPath, 'untracked.txt'), 'untracked\n')

    const entries = await createEntries(repoPath)

    expect(findEntry(entries, 'all', 'deleted.txt')?.status).toBe('deleted')
    expect(findEntry(entries, 'all', 'deleted.txt')?.rightSize).toBeNull()
    expect(findEntry(entries, 'all', 'modified.txt')?.rightSize).toBeNull()
    expect(findEntry(entries, 'all', 'untracked.txt')?.rightSize).toBeNull()
  })

  it('preserves rename metadata', async () => {
    const repoPath = await createRepo()
    await git(repoPath, ['config', 'status.renames', 'true'])
    await commitFile(repoPath, 'old-name.txt', 'content\n')

    await git(repoPath, ['mv', 'old-name.txt', 'new-name.txt'])

    const entries = await createEntries(repoPath)
    const stagedEntry = findEntry(entries, 'staged', 'new-name.txt')

    expect(stagedEntry?.status).toBe('renamed')
    expect(stagedEntry?.oldPath).toBe('old-name.txt')
    expect(stagedEntry?.displayPath).toBe('old-name.txt -> new-name.txt')
    expect(stagedEntry?.rightSize).toBeNull()
  })

  it('keeps delete/add status snapshots without raw rename fallback', async () => {
    const repoPath = await createRepo()
    await git(repoPath, ['config', 'status.renames', 'false'])
    await commitFile(repoPath, 'old-name.txt', 'content\n')

    await git(repoPath, ['rm', 'old-name.txt'])
    await writeFile(join(repoPath, 'new-name.txt'), 'content\n')
    await git(repoPath, ['add', 'new-name.txt'])

    const entries = await createEntries(repoPath)
    const deletedEntry = findEntry(entries, 'staged', 'old-name.txt')
    const stagedEntry = findEntry(entries, 'staged', 'new-name.txt')

    expect(deletedEntry?.status).toBe('deleted')
    expect(stagedEntry?.status).toBe('added')
    expect(stagedEntry?.oldPath).toBeNull()
    expect(stagedEntry?.rightSize).toBeNull()
  })

  it('opens staged added files as empty left and index right', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'baseline.txt', 'baseline\n')
    await writeFile(join(repoPath, 'staged.txt'), 'staged\n')
    await git(repoPath, ['add', 'staged.txt'])

    const result = await openEntry(repoPath, 'staged', 'staged.txt')

    expect(result.contentKind).toBe('text')
    expect(result.summary).toBe('Only the right file exists.')
    expect(result.rightLabel).toBe(':staged.txt')
    expect(result.text?.leftExists).toBe(false)
    expect(result.text?.rightText).toBe('staged\n')
  })

  it('opens unstaged modified files from index to working tree', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'index\n')
    await git(repoPath, ['add', 'tracked.txt'])
    await writeFile(join(repoPath, 'tracked.txt'), 'worktree\n')

    const result = await openEntry(repoPath, 'unstaged', 'tracked.txt')

    expect(result.contentKind).toBe('text')
    expect(result.leftLabel).toBe(':tracked.txt')
    expect(result.rightLabel).toBe('tracked.txt')
    expect(result.text?.leftText).toBe('index\n')
    expect(result.text?.rightText).toBe('worktree\n')
    expect(result.text?.rightCacheKey).toContain('git\u0000WORKTREE\u0000tracked.txt\u0000')
  })

  it('opens all modified files from HEAD to working tree', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'worktree\n')

    const result = await openEntry(repoPath, 'all', 'tracked.txt')

    expect(result.contentKind).toBe('text')
    expect(result.leftLabel).toBe('HEAD:tracked.txt')
    expect(result.rightLabel).toBe('tracked.txt')
    expect(result.text?.leftText).toBe('base\n')
    expect(result.text?.rightText).toBe('worktree\n')
    expect(result.text?.patchText).toContain('diff --git a/tracked.txt b/tracked.txt')
    expect(result.text?.patchText).toContain('-base')
    expect(result.text?.patchText).toContain('+worktree')
    expect(result.text?.patchCacheKey).toContain('git-patch')
  })

  it('opens untracked files as empty left and working tree right', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'baseline.txt', 'baseline\n')
    await writeFile(join(repoPath, 'untracked.txt'), 'untracked\n')

    const result = await openEntry(repoPath, 'untracked', 'untracked.txt')

    expect(result.contentKind).toBe('text')
    expect(result.summary).toBe('Only the right file exists.')
    expect(result.text?.leftExists).toBe(false)
    expect(result.text?.rightText).toBe('untracked\n')
  })

  it('shows a file that only the index has lost as untracked with its new text', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, '[id].ts', 'old\n')
    await commitFile(repoPath, 'i.ts', 'other\n')
    await git(repoPath, ['--literal-pathspecs', 'rm', '--cached', '-q', '--', '[id].ts'])
    await writeFile(join(repoPath, '[id].ts'), 'old\nnew\n')
    await writeFile(join(repoPath, 'i.ts'), 'other change\n')

    const entries = (await createEntries(repoPath)).filter((entry) => entry.path === '[id].ts')
    expect(entries.map((entry) => [entry.scope, entry.status])).toEqual([
      ['staged', 'deleted'], ['all', 'untracked'], ['untracked', 'untracked'],
    ])
    expect(entries[1]?.diffPatchText).toBeUndefined()

    const result = await openEntry(repoPath, 'all', '[id].ts')
    expect(result.text?.patchText ?? null).toBeNull()
    expect(result.text?.leftText).toBe('')
    expect(result.text?.rightText).toBe('old\nnew\n')
  })

  it('defers untracked binary detection until open', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'baseline.txt', 'baseline\n')
    await writeFile(join(repoPath, 'untracked.bin'), Uint8Array.from([0, 1, 2, 3]))

    const entries = await createEntries(repoPath)

    expect(findEntry(entries, 'all', 'untracked.bin')?.binary).toBeUndefined()
    expect(findEntry(entries, 'untracked', 'untracked.bin')?.binary).toBeUndefined()

    const result = await openEntry(repoPath, 'untracked', 'untracked.bin')

    expect(result.contentKind).toBe('unsupported')
    expect(result.unsupported?.reason).toBe('binary')
  })

  it('opens deleted files as HEAD left and empty right', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'deleted.txt', 'delete me\n')
    await unlink(join(repoPath, 'deleted.txt'))

    const result = await openEntry(repoPath, 'all', 'deleted.txt')

    expect(result.contentKind).toBe('text')
    expect(result.summary).toBe('Only the left file exists.')
    expect(result.text?.leftText).toBe('delete me\n')
    expect(result.text?.rightExists).toBe(false)
  })

  it('opens renamed files using the old path on the left and new path on the right', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'old-name.txt', 'old\n')
    await git(repoPath, ['mv', 'old-name.txt', 'new-name.txt'])

    const result = await openEntry(repoPath, 'staged', 'new-name.txt')

    expect(result.contentKind).toBe('text')
    expect(result.leftLabel).toBe('HEAD:old-name.txt')
    expect(result.rightLabel).toBe(':new-name.txt')
    expect(result.text?.leftText).toBe('old\n')
    expect(result.text?.rightText).toBe('old\n')
  })

  it('opens binary files as unsupported', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'binary.bin', 'base\n')
    await writeFile(join(repoPath, 'binary.bin'), Uint8Array.from([0, 1, 2, 3]))

    const entries = await createEntries(repoPath)
    expect(findEntry(entries, 'all', 'binary.bin')?.binary).toBe(true)
    expect(findEntry(entries, 'unstaged', 'binary.bin')?.binary).toBe(true)

    const result = await openEntry(repoPath, 'all', 'binary.bin')

    expect(result.contentKind).toBe('unsupported')
    expect(result.unsupported?.reason).toBe('binary')
  })

  it('opens too-large files as unsupported', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'large.txt', 'base\n')
    await writeFile(join(repoPath, 'large.txt'), `${'a'.repeat(MAX_TEXT_BYTES + 1)}\n`)

    const result = await openEntry(repoPath, 'all', 'large.txt')

    expect(result.contentKind).toBe('unsupported')
    expect(result.unsupported?.reason).toBe('tooLarge')
  })

})

describe('GitProvider ref range and commit entries', () => {
  afterEach(disposeAllGitObjectStores)

  it('diffs base against head for two-dot ranges', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'shared.txt', 'base\n')
    await git(repoPath, ['checkout', '-b', 'feature/topic'])
    await commitFile(repoPath, 'feature.txt', 'feature\n')
    await commitFile(repoPath, 'shared.txt', 'feature change\n')

    const provider = new GitProvider()
    const sessionData = await provider.create(
      refRangeSource(repoPath, 'main', 'feature/topic', 'twoDot'),
      defaultOptions(),
    )

    const paths = sessionData.entries.map((entry) => entry.path).sort()
    expect(paths).toEqual(['feature.txt', 'shared.txt'])
    expect(sessionData.entries.find((entry) => entry.path === 'feature.txt')?.status).toBe('added')
    expect(sessionData.entries.find((entry) => entry.path === 'shared.txt')?.status).toBe('modified')
  })

  it('ignores base-only changes for three-dot ranges', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'shared.txt', 'base\n')
    await git(repoPath, ['checkout', '-b', 'feature/topic'])
    await commitFile(repoPath, 'feature.txt', 'feature\n')
    await git(repoPath, ['checkout', 'main'])
    await commitFile(repoPath, 'base-only.txt', 'base only\n')

    const provider = new GitProvider()
    const threeDot = await provider.create(
      refRangeSource(repoPath, 'main', 'feature/topic', 'threeDot'),
      defaultOptions(),
    )
    const twoDot = await provider.create(
      refRangeSource(repoPath, 'main', 'feature/topic', 'twoDot'),
      defaultOptions(),
    )

    expect(threeDot.entries.map((entry) => entry.path)).toEqual(['feature.txt'])
    expect(twoDot.entries.map((entry) => entry.path).sort()).toEqual([
      'base-only.txt',
      'feature.txt',
    ])
  })

  it('opens ref range entries with base content left and head content right', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'shared.txt', 'base\n')
    await git(repoPath, ['checkout', '-b', 'feature/topic'])
    await commitFile(repoPath, 'shared.txt', 'feature change\n')

    const provider = new GitProvider()
    const source = refRangeSource(repoPath, 'main', 'feature/topic', 'twoDot')
    const sessionData = await provider.create(source, defaultOptions())
    const entry = sessionData.entries.find((item) => item.path === 'shared.txt')
    if (!entry) {
      throw new Error('Missing shared.txt range entry.')
    }

    const result = await provider.openEntry({
      source,
      options: defaultOptions(),
      entryData: sessionData.entryData,
    }, entry.id, defaultOptions())

    expect(result.contentKind).toBe('text')
    expect(result.leftLabel).toBe('main:shared.txt')
    expect(result.rightLabel).toBe('feature/topic:shared.txt')
    expect(result.text?.leftText).toBe('base\n')
    expect(result.text?.rightText).toBe('feature change\n')
  })

  it('preserves renames in ref range diffs', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'old-name.txt', 'stable content\n')
    await git(repoPath, ['checkout', '-b', 'feature/rename'])
    await git(repoPath, ['mv', 'old-name.txt', 'new-name.txt'])
    await git(repoPath, ['commit', '-m', 'Rename file'])

    const provider = new GitProvider()
    const source = refRangeSource(repoPath, 'main', 'feature/rename', 'threeDot')
    const sessionData = await provider.create(source, defaultOptions())
    const entry = sessionData.entries[0]

    expect(entry?.status).toBe('renamed')
    expect(entry?.oldPath).toBe('old-name.txt')
    expect(entry?.path).toBe('new-name.txt')

    const result = await provider.openEntry({
      source,
      options: defaultOptions(),
      entryData: sessionData.entryData,
    }, entry.id, defaultOptions())

    expect(result.text?.leftText).toBe('stable content\n')
    expect(result.text?.rightText).toBe('stable content\n')
  })

  it('shows changes of files with umlauts and emoji in their names', async () => {
    const repoPath = await createRepo()
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index}\n`)
    await commitFile(repoPath, 'Übersicht 😀.txt', 'old\n')
    await commitFile(repoPath, 'alt für.txt', lines.join(''))
    await writeFile(join(repoPath, 'Übersicht 😀.txt'), 'new\n')
    await git(repoPath, ['mv', 'alt für.txt', 'neu 漢字.txt'])
    await writeFile(join(repoPath, 'neu 漢字.txt'), `${lines.join('')}more\n`)
    await git(repoPath, ['add', 'neu 漢字.txt'])

    const entries = await createEntries(repoPath)
    expect(findEntry(entries, 'all', 'Übersicht 😀.txt')?.diffPatchText).toContain('+++ b/Übersicht 😀.txt')
    expect(findEntry(entries, 'unstaged', 'Übersicht 😀.txt')?.diffPatchText).toContain('-old\n+new')
    const renamed = findEntry(entries, 'staged', 'neu 漢字.txt')
    expect(renamed?.oldPath).toBe('alt für.txt')
    expect(renamed?.diffPatchText).toContain('rename from alt für.txt\nrename to neu 漢字.txt')
    expect(renamed?.diffPatchText).toContain('+more')

    await git(repoPath, ['commit', '-am', 'Change both'])
    const provider = new GitProvider()
    const source = commitSource(repoPath, 'HEAD')
    const { entries: committed, entryData } = await provider.create(source, defaultOptions())
    expect(committed.map(({ path, oldPath, status }) => [path, oldPath, status]).sort()).toEqual([
      ['neu 漢字.txt', 'alt für.txt', 'renamed'],
      ['Übersicht 😀.txt', null, 'modified'],
    ])
    for (const entry of committed) {
      const { text } = await provider.openEntry({ source, options: defaultOptions(), entryData }, entry.id, defaultOptions())
      expect(text?.patchText).toContain(`+++ b/${entry.path}`)
      expect(text?.leftText).not.toBe(text?.rightText)
    }
  })

  it('rejects unresolvable refs with a clear error', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')

    const provider = new GitProvider()

    await expect(provider.create(
      refRangeSource(repoPath, 'does-not-exist', 'main', 'twoDot'),
      defaultOptions(),
    )).rejects.toThrow("Base ref 'does-not-exist' could not be resolved.")
    await expect(provider.create(
      commitSource(repoPath, 'not-a-commit'),
      defaultOptions(),
    )).rejects.toThrow("Commit 'not-a-commit' could not be resolved.")
  })

  it('diffs a single commit against its parent', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'first\n')
    await commitFile(repoPath, 'tracked.txt', 'second\n')

    const provider = new GitProvider()
    const source = commitSource(repoPath, 'HEAD')
    const sessionData = await provider.create(source, defaultOptions())

    expect(sessionData.entries.map((entry) => entry.path)).toEqual(['tracked.txt'])
    expect(sessionData.entries[0]?.status).toBe('modified')

    const result = await provider.openEntry({
      source,
      options: defaultOptions(),
      entryData: sessionData.entryData,
    }, sessionData.entries[0].id, defaultOptions())

    expect(result.text?.leftText).toBe('first\n')
    expect(result.text?.rightText).toBe('second\n')
  })

  it('treats a root commit as empty left against the commit', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'first\n')

    const provider = new GitProvider()
    const source = commitSource(repoPath, 'HEAD')
    const sessionData = await provider.create(source, defaultOptions())

    expect(sessionData.entries.map((entry) => entry.path)).toEqual(['tracked.txt'])
    expect(sessionData.entries[0]?.status).toBe('added')

    const result = await provider.openEntry({
      source,
      options: defaultOptions(),
      entryData: sessionData.entryData,
    }, sessionData.entries[0].id, defaultOptions())

    expect(result.summary).toBe('Only the right file exists.')
    expect(result.text?.leftExists).toBe(false)
    expect(result.text?.rightText).toBe('first\n')
  })

  it('diffs a merge commit against its first parent', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'main.txt', 'main\n')
    await git(repoPath, ['checkout', '-b', 'feature/merge'])
    await commitFile(repoPath, 'feature.txt', 'feature\n')
    await git(repoPath, ['checkout', 'main'])
    await commitFile(repoPath, 'main.txt', 'main update\n')
    await git(repoPath, ['merge', '--no-ff', '-m', 'Merge feature', 'feature/merge'])

    const provider = new GitProvider()
    const sessionData = await provider.create(
      commitSource(repoPath, 'HEAD'),
      defaultOptions(),
    )

    // First-parent diff shows only what the merge brought in from the branch.
    expect(sessionData.entries.map((entry) => entry.path)).toEqual(['feature.txt'])
    expect(sessionData.entries[0]?.status).toBe('added')
  })
})

function refRangeSource(
  repoPath: string,
  baseRef: string,
  headRef: string,
  notation: 'twoDot' | 'threeDot',
): DiffSource {
  return {
    kind: 'git',
    repoPath,
    repositoryRoot: repoPath,
    selection: {
      kind: 'refRange',
      baseRef,
      headRef,
      notation,
    },
  }
}

function commitSource(repoPath: string, commitRef: string): DiffSource {
  return {
    kind: 'git',
    repoPath,
    repositoryRoot: repoPath,
    selection: {
      kind: 'commit',
      commitRef,
    },
  }
}

async function createEntries(repoPath: string) {
  const provider = new GitProvider()
  const sessionData = await provider.create(gitSource(repoPath), defaultOptions())
  return sessionData.entries
}

async function openEntry(
  repoPath: string,
  scope: GitWorkingTreeScope,
  path: string,
) {
  const provider = new GitProvider()
  const source = gitSource(repoPath)
  const options = defaultOptions()
  const sessionData = await provider.create(source, options)
  const entry = findEntry(sessionData.entries, scope, path)
  if (!entry) {
    throw new Error(`Missing test entry for ${scope}:${path}.`)
  }

  return provider.openEntry({
    source,
    options,
    entryData: sessionData.entryData,
  }, entry.id, options)
}

function gitSource(repoPath: string): DiffSource {
  return {
    kind: 'git',
    repoPath,
    repositoryRoot: repoPath,
    selection: {
      kind: 'workingTree',
      initialScope: 'all',
    },
  }
}

function defaultOptions() {
  return {
    ignoreWhitespace: false,
    ignoreCase: false,
  }
}

async function gitAllowFailure(repoPath: string, args: string[]) {
  try {
    await git(repoPath, args)
  } catch {
    return
  }

  throw new Error(`Expected git ${args.join(' ')} to fail.`)
}

function findEntry(
  entries: DiffEntry[],
  scope: GitWorkingTreeScope,
  path: string,
) {
  return entries.find((entry) => entry.scope === scope && entry.path === path)
}

function expectCapabilities(
  entry: DiffEntry | undefined,
  capabilities: GitWorkingTreeReviewCapabilities,
) {
  expect(entry?.gitReviewCapabilities).toEqual(capabilities)
}

import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { parseGithubPullRequestUrl } from '../../../src/lib/github/github-url'
import type { DiffEntry, DiffSource, GitWorkingTreeScope } from '../../../src/lib/types'
import { validateGitRepository } from '../git/git-repository'
import { disposeAllGitObjectStores } from '../git/git-object-store'
import { GithubProvider } from '../providers/github-provider'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { DiffSessionService } from './diff-session-service'

// End-to-end smoke tests for the user flows behind the setup modes, driven
// through the same service stack the renderer reaches over IPC. UI-level
// behavior (slider, screens) is covered by svelte-check and component logic
// tests; these verify that every mode produces entries and file diffs.

const execFileAsync = promisify(execFile)
// Vitest runs with the project root as cwd.
const FIXTURES = resolve(process.cwd(), 'test-fixtures/directories')

const tempDirs: string[] = []
const options = { ignoreWhitespace: false, ignoreCase: false }

function createService() {
  return new DiffSessionService({
    localProvider: new LocalProvider(),
    gitProvider: new GitProvider(),
    githubProvider: new GithubProvider(),
  })
}

afterEach(async () => {
  vi.unstubAllGlobals()
  disposeAllGitObjectStores()
  await new Promise((resolve) => setTimeout(resolve, 50))
  for (const path of tempDirs.splice(0)) {
    await removeTempPath(path)
  }
}, 30000)

describe('local compare flow', () => {
  it('creates a local directory session with entries and opens a file diff', async () => {
    const service = createService()
    const session = await service.create({
      kind: 'local',
      leftPath: join(FIXTURES, 'left'),
      rightPath: join(FIXTURES, 'right'),
      compareMode: 'directory',
    }, options)

    expect(session.entries.length).toBeGreaterThan(0)

    const modified = session.entries.find((entry) => entry.path === 'inline-change.css')
    expect(modified).toBeDefined()

    const diff = await service.openEntry(session.sessionId, modified!.id, options)
    expect(diff.contentKind).toBe('text')
    expect(diff.text?.leftText).not.toBe(diff.text?.rightText)
  })
})

describe('git compare flow', () => {
  it('rejects non-git folders and accepts real repositories', async () => {
    const plainFolder = await makeTempDir('diffly-smoke-plain-')
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')

    const invalid = await validateGitRepository(plainFolder)
    expect(invalid.valid).toBe(false)

    const valid = await validateGitRepository(repoPath)
    expect(valid.valid).toBe(true)
    expect(valid.repositoryRoot).toBeTruthy()
  }, 15000)

  it('runs a working tree session with scope filtering and per-scope contents', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'both.txt', 'base\n')

    // both.txt: staged "staged" + unstaged "worktree"; plus one untracked file.
    await writeFile(join(repoPath, 'both.txt'), 'staged\n')
    await git(repoPath, ['add', 'both.txt'])
    await writeFile(join(repoPath, 'both.txt'), 'worktree\n')
    await writeFile(join(repoPath, 'new.txt'), 'untracked\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)

    const entries = service.listEntries(session.sessionId)
    const all = entries.filter((entry) => entry.scope === 'all')
    const staged = entries.filter((entry) => entry.scope === 'staged')
    const unstaged = entries.filter((entry) => entry.scope === 'unstaged')
    const untracked = entries.filter((entry) => entry.scope === 'untracked')

    expect(all.map((entry) => entry.path).sort()).toEqual(['both.txt', 'new.txt'])
    expect(staged.map((entry) => entry.path)).toEqual(['both.txt'])
    expect(unstaged.map((entry) => entry.path)).toEqual(['both.txt'])
    expect(untracked.map((entry) => entry.path)).toEqual(['new.txt'])

    // The same path opens scope-specific contents through its scoped entry id.
    const stagedDiff = await service.openEntry(session.sessionId, staged[0].id, options)
    expect(stagedDiff.text?.leftText).toBe('base\n')
    expect(stagedDiff.text?.rightText).toBe('staged\n')

    const unstagedDiff = await service.openEntry(session.sessionId, unstaged[0].id, options)
    expect(unstagedDiff.text?.leftText).toBe('staged\n')
    expect(unstagedDiff.text?.rightText).toBe('worktree\n')

    const allEntry = all.find((entry) => entry.path === 'both.txt')
    const allDiff = await service.openEntry(session.sessionId, allEntry!.id, options)
    expect(allDiff.text?.leftText).toBe('base\n')
    expect(allDiff.text?.rightText).toBe('worktree\n')
  }, 15000)

  it('refreshes a session idempotently after the working tree changed', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    expect(session.entries).toEqual([])

    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')

    const refreshedOnce = await service.refresh(session.sessionId)
    const refreshedTwice = await service.refresh(session.sessionId)

    expect(refreshedOnce.sessionId).toBe(session.sessionId)
    expect(refreshedTwice.entries.map((entry) => entry.path)).toContain('tracked.txt')
    expect(refreshedTwice.entries).toEqual(refreshedOnce.entries)
  }, 15000)

  it('stages a working tree entry from the all scope', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'tracked.txt')

    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'stage')

    expect(await gitOutput(repoPath, ['diff', '--cached'])).toContain('+changed')
    expect((await gitOutput(repoPath, ['diff'])).trim()).toBe('')
  }, 15000)

  it('unstages a working tree entry from the all scope', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')
    await git(repoPath, ['add', 'tracked.txt'])

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'tracked.txt')

    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'unstage')

    expect((await gitOutput(repoPath, ['diff', '--cached'])).trim()).toBe('')
    expect(await gitOutput(repoPath, ['diff'])).toContain('+changed')
  }, 15000)

  it('discards only unstaged changes from all when staged changes also exist', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'staged\n')
    await git(repoPath, ['add', 'tracked.txt'])
    await writeFile(join(repoPath, 'tracked.txt'), 'worktree\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'tracked.txt')

    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard')

    expect(normalizeLineEndings(await readFile(join(repoPath, 'tracked.txt'), 'utf8')))
      .toBe('staged\n')
    expect(await gitOutput(repoPath, ['diff', '--cached'])).toContain('+staged')
    expect((await gitOutput(repoPath, ['diff'])).trim()).toBe('')
  }, 15000)

  it('changes only the chosen file when its name reads like a pattern', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'i.ts', 'base\n')
    await commitFile(repoPath, '[id].ts', 'base\n')
    await writeFile(join(repoPath, 'i.ts'), 'other work\n')
    await writeFile(join(repoPath, '[id].ts'), 'changed\n')

    const service = createService()
    const apply = async (scope: 'staged' | 'unstaged', action: 'stage' | 'unstage' | 'discard') => {
      const session = await service.create(gitWorkingTreeSource(repoPath), options)
      const entry = findSessionEntry(session.entries, scope, '[id].ts')
      const opened = await service.openEntry(session.sessionId, entry.id, options)
      expect(opened.text?.patchText).not.toContain('other work')
      await service.applyGitWorkingTreeAction(session.sessionId, entry.id, action)
    }

    await apply('unstaged', 'stage')
    expect(await gitOutput(repoPath, ['diff', '--cached', '--name-only'])).toBe('[id].ts\n')

    await git(repoPath, ['add', '--', 'i.ts'])
    await apply('staged', 'unstage')
    expect(await gitOutput(repoPath, ['diff', '--cached', '--name-only'])).toBe('i.ts\n')
    await git(repoPath, ['reset'])

    await apply('unstaged', 'discard')
    expect(normalizeLineEndings(await readFile(join(repoPath, '[id].ts'), 'utf8'))).toBe('base\n')
    expect(await readFile(join(repoPath, 'i.ts'), 'utf8')).toBe('other work\n')
  }, 15000)

  it.each([
    ['a folder with a new file', 'foo', 'foo/bar'],
    ['a folder with an ignored file', 'foo', 'foo/ignored'],
    ['a folder with another repository', 'foo', 'foo/.git/config'],
    ['a file in place of its folder', 'dir/foo', 'dir'],
  ])('does not discard a deleted file when that would delete %s', async (_name, path, untracked) => {
    const repoPath = await createRepo()
    await mkdir(join(repoPath, 'dir'))
    await commitFile(repoPath, '.gitignore', 'ignored\n')
    await commitFile(repoPath, path, 'base\n')
    await rm(join(repoPath, path.split('/')[0]!), { recursive: true })
    await mkdir(join(repoPath, untracked, '..'), { recursive: true })
    await writeFile(join(repoPath, untracked), 'mine\n')

    const service = createService()
    for (const scope of ['all', 'unstaged'] as const) {
      const session = await service.create(gitWorkingTreeSource(repoPath), options)
      const entry = findSessionEntry(session.entries, scope, path)
      await expect(service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard'))
        .rejects.toThrow('is in its place now')
      expect(await readFile(join(repoPath, untracked), 'utf8')).toBe('mine\n')
    }
  }, 15000)

  it('does not discard a staged file from all when a repository has replaced it', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'foo', 'base\n')
    await writeFile(join(repoPath, 'foo'), 'staged\n')
    await git(repoPath, ['add', 'foo'])
    await rm(join(repoPath, 'foo'))
    await mkdir(join(repoPath, 'foo'))
    await git(join(repoPath, 'foo'), ['init'])
    await git(join(repoPath, 'foo'), ['config', 'user.email', 'test@example.com'])
    await git(join(repoPath, 'foo'), ['config', 'user.name', 'Test User'])
    await commitFile(join(repoPath, 'foo'), 'bar', 'mine\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'foo')
    await expect(service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard'))
      .rejects.toThrow('is in its place now')
    expect(await fileExists(join(repoPath, 'foo', 'bar'))).toBe(true)
  }, 15000)

  it('stages only the deletion from all when a folder has replaced a newly staged file', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'other', 'base\n')
    await writeFile(join(repoPath, 'foo'), 'staged\n')
    await git(repoPath, ['add', 'foo'])
    await rm(join(repoPath, 'foo'))
    await mkdir(join(repoPath, 'foo'))
    await writeFile(join(repoPath, 'foo', 'bar'), 'mine\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'foo')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'stage')
    expect(await gitOutput(repoPath, ['status', '--porcelain'])).toBe('?? foo/\n')
  }, 15000)

  it.each(['stage', 'discard'] as const)('can %s a further change of a renamed file from all', async (action) => {
    const repoPath = await createRepo()
    const text = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join('')
    await commitFile(repoPath, 'foo', text)
    await git(repoPath, ['mv', 'foo', 'renamed'])
    await writeFile(join(repoPath, 'renamed'), `${text}more\n`)

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'renamed')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, action)
    expect(await gitOutput(repoPath, ['status', '--porcelain'])).toBe('R  foo -> renamed\n')
    const staged = normalizeLineEndings(await gitOutput(repoPath, ['show', ':renamed']))
    expect(staged).toBe(action === 'stage' ? `${text}more\n` : text)
  }, 15000)

  it('unstages a new file with further changes in a repository without a commit', async () => {
    const repoPath = await createRepo()
    await writeFile(join(repoPath, 'new.txt'), 'staged\n')
    await git(repoPath, ['add', 'new.txt'])
    await writeFile(join(repoPath, 'new.txt'), 'changed\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'staged', 'new.txt')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'unstage')
    expect(await gitOutput(repoPath, ['status', '--porcelain'])).toBe('?? new.txt\n')
    expect(await readFile(join(repoPath, 'new.txt'), 'utf8')).toBe('changed\n')
  }, 15000)

  it('does not touch the files inside a submodule on discard', async () => {
    const inner = await createRepo()
    await commitFile(inner, 'file.txt', 'base\n')
    const repoPath = await createRepo()
    await git(repoPath, ['-c', 'protocol.file.allow=always', 'submodule', 'add', inner, 'sub'])
    await git(repoPath, ['commit', '-m', 'Add submodule'])
    await git(repoPath, ['config', 'submodule.recurse', 'true'])
    await writeFile(join(repoPath, 'sub', 'file.txt'), 'mine\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'unstaged', 'sub')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard')
    expect(await readFile(join(repoPath, 'sub', 'file.txt'), 'utf8')).toBe('mine\n')
  }, 15000)

  it.each([
    ['foo', 'foo/bar'],
    ['dir/foo', 'dir'],
  ])('does not unstage a deleted %s when that would drop the staged %s', async (path, staged) => {
    const repoPath = await createRepo()
    await mkdir(join(repoPath, 'dir'))
    await commitFile(repoPath, path, 'base\n')
    await rm(join(repoPath, path.split('/')[0]!), { recursive: true })
    await mkdir(join(repoPath, staged, '..'), { recursive: true })
    await writeFile(join(repoPath, staged), 'something else\n')
    await git(repoPath, ['add', '-A'])

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'staged', path)
    await expect(service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'unstage'))
      .rejects.toThrow('is staged in its place')
    expect(normalizeLineEndings(await gitOutput(repoPath, ['show', `:${staged}`]))).toBe('something else\n')

    // The other way round works: first the new file, then the deletion if it is still staged.
    for (const next of [staged, path]) {
      const { sessionId, entries } = await service.create(gitWorkingTreeSource(repoPath), options)
      const nextEntry = entries.find((item) => item.scope === 'staged' && item.path === next)
      if (nextEntry) await service.applyGitWorkingTreeAction(sessionId, nextEntry.id, 'unstage')
    }
    expect((await gitOutput(repoPath, ['diff', '--cached'])).trim()).toBe('')
  }, 15000)

  it('unstages a rename into a folder with the old name', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'foo', 'one\ntwo\nthree\n')
    await git(repoPath, ['mv', 'foo', 'tmp'])
    await mkdir(join(repoPath, 'foo'))
    await git(repoPath, ['mv', 'tmp', 'foo/bar'])

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'staged', 'foo/bar')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'unstage')
    expect((await gitOutput(repoPath, ['diff', '--cached'])).trim()).toBe('')
  }, 15000)

  it('discards a deleted file whose folder is gone or empty', async () => {
    const repoPath = await createRepo()
    await mkdir(join(repoPath, 'dir'))
    for (const path of ['dir/one', 'two']) {
      await commitFile(repoPath, path, 'base\n')
      await rm(join(repoPath, path))
    }
    await rm(join(repoPath, 'dir'), { recursive: true })
    await mkdir(join(repoPath, 'two'))

    const service = createService()
    for (const path of ['dir/one', 'two']) {
      const session = await service.create(gitWorkingTreeSource(repoPath), options)
      const entry = findSessionEntry(session.entries, 'unstaged', path)
      await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard')
      expect(normalizeLineEndings(await readFile(join(repoPath, path), 'utf8'))).toBe('base\n')
    }
  }, 15000)

  it('stages only the deletion when a folder has replaced the file', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'foo', 'base\n')
    await rm(join(repoPath, 'foo'))
    await mkdir(join(repoPath, 'foo'))
    await writeFile(join(repoPath, 'foo', 'bar'), 'mine\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'unstaged', 'foo')
    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'stage')

    expect(await gitOutput(repoPath, ['status', '--porcelain'])).toBe('D  foo\n?? foo/\n')
  }, 15000)

  it('discards untracked files without cleaning directories', async () => {
    const repoPath = await createRepo()
    await writeFile(join(repoPath, 'new.txt'), 'untracked\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'new.txt')

    await service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'discard')

    expect(await fileExists(join(repoPath, 'new.txt'))).toBe(false)
  }, 15000)

  it('rejects stale working tree review entries', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = findSessionEntry(session.entries, 'all', 'tracked.txt')
    await git(repoPath, ['restore', '--worktree', '--', 'tracked.txt'])

    await expect(
      service.applyGitWorkingTreeAction(session.sessionId, entry.id, 'stage'),
    ).rejects.toThrow('This file is no longer in that review state.')
  }, 15000)

  it('rejects opening entries from a disposed session', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')
    await writeFile(join(repoPath, 'tracked.txt'), 'changed\n')

    const service = createService()
    const session = await service.create(gitWorkingTreeSource(repoPath), options)
    const entry = session.entries[0]
    expect(entry).toBeDefined()

    service.dispose(session.sessionId)

    expect(() => service.openEntry(session.sessionId, entry.id, options))
      .toThrow('Diff session was not found.')
  }, 15000)
})

describe('github compare flow', () => {
  it('parses a PR URL into a source the session service accepts', async () => {
    const source = parseGithubPullRequestUrl('github.com/owner/repo/pull/12')
    expect(source).not.toBeNull()

    stubGithubFetch({
      diff: [
        'diff --git a/src/changed.ts b/src/changed.ts',
        'index 111..222 100644',
        '--- a/src/changed.ts',
        '+++ b/src/changed.ts',
        '@@ -1 +1 @@',
        '-left',
        '+right',
        'diff --git a/src/added.ts b/src/added.ts',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/added.ts',
        '@@ -0,0 +1 @@',
        '+added',
        'diff --git a/src/removed.ts b/src/removed.ts',
        'deleted file mode 100644',
        '--- a/src/removed.ts',
        '+++ /dev/null',
        '@@ -1 +0,0 @@',
        '-removed',
        'diff --git a/src/old.ts b/src/renamed.ts',
        'similarity index 100%',
        'rename from src/old.ts',
        'rename to src/renamed.ts',
        '--- a/src/old.ts',
        '+++ b/src/renamed.ts',
        '@@ -1 +1 @@',
        ' same',
      ].join('\n'),
    })

    const service = createService()
    const session = await service.create(source as DiffSource, options)

    expect(session.entries.map((entry) => entry.path)).toEqual([
      'src/changed.ts',
      'src/added.ts',
      'src/removed.ts',
      'src/renamed.ts',
    ])

    const byPath = new Map(session.entries.map((entry) => [entry.path, entry]))

    const modified = await service.openEntry(session.sessionId, byPath.get('src/changed.ts')!.id, options)
    expect(modified.text?.leftText).toBe('@@ -1 +1 @@\nleft')
    expect(modified.text?.rightText).toBe('@@ -1 +1 @@\nright')

    const added = await service.openEntry(session.sessionId, byPath.get('src/added.ts')!.id, options)
    expect(added.summary).toBe('Only the right file exists.')
    expect(added.text?.rightText).toBe('@@ -0,0 +1 @@\nadded')

    const removed = await service.openEntry(session.sessionId, byPath.get('src/removed.ts')!.id, options)
    expect(removed.summary).toBe('Only the left file exists.')
    expect(removed.text?.leftText).toBe('@@ -1 +0,0 @@\nremoved')

    const renamedEntry = byPath.get('src/renamed.ts')!
    expect(renamedEntry.oldPath).toBe('src/old.ts')
    expect(renamedEntry.displayPath).toBe('src/old.ts -> src/renamed.ts')
    const renamed = await service.openEntry(session.sessionId, renamedEntry.id, options)
    expect(renamed.text?.leftText).toBe('@@ -1 +1 @@\nsame')
    expect(renamed.text?.rightText).toBe('@@ -1 +1 @@\nsame')
  })

  it('renders binary PR files as unsupported', async () => {
    stubGithubFetch({
      diff: [
        'diff --git a/image.bin b/image.bin',
        'index 111..222 100644',
        'Binary files a/image.bin and b/image.bin differ',
      ].join('\n'),
    })

    const service = createService()
    const session = await service.create(githubSource(), options)
    const diff = await service.openEntry(session.sessionId, session.entries[0].id, options)

    expect(diff.contentKind).toBe('unsupported')
    expect(diff.unsupported?.reason).toBe('binary')
  })

  it('surfaces rate-limit failures with a UI-ready message', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', {
      status: 403,
      headers: { 'x-ratelimit-remaining': '0' },
    }))

    const service = createService()

    await expect(service.create(githubSource(), options)).rejects.toThrow(
      'GitHub could not load this diff. It may be private or rate-limited.',
    )
  })

  it('surfaces missing PRs with a UI-ready message', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 404 }))

    const service = createService()

    await expect(service.create(githubSource(), options)).rejects.toThrow(
      'GitHub could not find this pull request. It may not exist or the repository may be private.',
    )
  })
})

interface GithubFetchStub {
  diff: string
}

// Minimal GitHub web diff double. The provider intentionally avoids the REST
// API here so public diffs still work when the unauthenticated core limit is 0.
function stubGithubFetch(stub: GithubFetchStub) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.hostname === 'github.com' && url.pathname.endsWith('.diff')) {
      return new Response(stub.diff, { status: 200 })
    }

    return new Response('{}', { status: 404 })
  })
}

function githubSource(): DiffSource {
  return {
    kind: 'githubPullRequest',
    owner: 'owner',
    repo: 'repo',
    pullNumber: 12,
    url: 'https://github.com/owner/repo/pull/12',
  }
}

function gitWorkingTreeSource(repoPath: string): DiffSource {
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

async function makeTempDir(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(path)
  await mkdir(path, { recursive: true })
  return path
}

async function createRepo() {
  const repoPath = await makeTempDir('diffly-smoke-repo-')
  await initGitRepo(repoPath)
  await git(repoPath, ['config', 'user.email', 'test@example.com'])
  await git(repoPath, ['config', 'user.name', 'Test User'])
  return repoPath
}

async function commitFile(repoPath: string, relativePath: string, content: string) {
  await writeFile(join(repoPath, relativePath), content)
  await git(repoPath, ['add', relativePath])
  await git(repoPath, ['commit', '-m', `Commit ${relativePath}`])
}

async function git(repoPath: string, args: string[]) {
  await execFileAsync('git', args, {
    cwd: repoPath,
    windowsHide: true,
  })
}

async function gitOutput(repoPath: string, args: string[]) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repoPath,
    windowsHide: true,
  })
  return String(stdout)
}

async function initGitRepo(repoPath: string) {
  await git(repoPath, ['init'])
  await git(repoPath, ['checkout', '-b', 'main'])
}

async function removeTempPath(path: string) {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      await rm(path, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt === 8 || (code !== 'EBUSY' && code !== 'ENOTEMPTY' && code !== 'EPERM')) {
        throw error
      }

      await new Promise((resolve) => setTimeout(resolve, attempt * 250))
    }
  }
}

function findSessionEntry(
  entries: DiffEntry[],
  scope: GitWorkingTreeScope,
  path: string,
) {
  const entry = entries.find((candidate) => candidate.scope === scope && candidate.path === path)
  if (!entry) {
    throw new Error(`Missing test entry for ${scope}:${path}.`)
  }

  return entry
}

async function fileExists(path: string) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function normalizeLineEndings(text: string) {
  return text.replace(/\r\n/g, '\n')
}

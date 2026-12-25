import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComparisonSearchQuery, SearchMatch } from '../../../src/lib/search-types'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { DocumentService } from '../documents/document-service'
import { GithubProvider } from '../providers/github-provider'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { OperationJournal } from '../review/operation-journal'
import { PartialApplyService } from '../review/partial-apply-service'
import { createPatchlessLines } from './patchless-lines'
import { SearchService } from './search-service'

vi.mock('node:child_process', async (importActual) => {
  const actual = await importActual<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const git = promisify(execFile)
const OPTIONS = { ignoreCase: false, ignoreWhitespace: false }

let root: string

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'diffly-search-')) })
// Git's object reader may hold the folder for a moment after the session ended.
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }))

describe('searching a local comparison', () => {
  beforeEach(async () => {
    await mkdir(join(root, 'left'))
    await mkdir(join(root, 'right'))
    await writePair('crlf.txt', 'one\r\ntwo needle\r\n\r\nNeedle needle', 'one\rtwo\rneedle\r')
    await writePair('encoded.txt', Buffer.from('\ufeffgröße needle\n', 'utf8'), 'x\n')
    await writePair('legacy.txt', Buffer.from([0x47, 0x72, 0xfc, 0x6e, 0x0a]), 'Gr\n')
    await writePair('long.txt', `${'x'.repeat(1500)}needle\n`, 'y\n')
  })

  it('finds every match with its line, columns and preview', async () => {
    const matches = await searchLocal('needle')

    expect(summarize(matches)).toEqual([
      'crlf.txt left 2:4-10',
      'crlf.txt left 4:0-6',
      'crlf.txt left 4:7-13',
      'crlf.txt right 3:0-6',
      'encoded.txt left 1:6-12',
      'long.txt left 1:1500-1506',
    ])
    expect(matches.find((match) => match.path === 'encoded.txt')?.preview).toBe('größe needle')
    expect(matches.find((match) => match.path === 'long.txt')?.preview).toBe('x'.repeat(1000))
  })

  it('honours case, whole words, regular expressions and the path filter', async () => {
    expect(summarize(await searchLocal('Needle', { caseSensitive: true }))).toEqual(['crlf.txt left 4:0-6'])
    expect(summarize(await searchLocal('needle', { wholeWord: true }))).not.toContain('long.txt left 1:1500-1506')
    expect(summarize(await searchLocal('^t.o', { regex: true }))).toEqual([
      'crlf.txt left 2:0-3',
      'crlf.txt right 2:0-3',
    ])
    expect(summarize(await searchLocal('needle', { pathFilter: 'long.*' }))).toEqual(['long.txt left 1:1500-1506'])
    expect(summarize(await searchLocal('GRÜN'))).toEqual(['legacy.txt left 1:0-4'])
  })

  it('sees a file that changed since the last search of the same session', async () => {
    const { search, sessionId } = await openLocal()
    expect(await run(search, sessionId, query('added'))).toEqual([])
    await writeFile(join(root, 'right', 'long.txt'), 'added later\n')
    expect(summarize(await run(search, sessionId, query('added')))).toEqual(['long.txt right 1:0-5'])
    await rm(join(root, 'right', 'long.txt'))
    expect(await run(search, sessionId, query('added'))).toEqual([])
  })

  it('returns more matches than one poll can carry', async () => {
    await writePair('many.txt', 'hit\n'.repeat(12_345), 'none\n')
    const matches = await searchLocal('hit')

    expect(matches).toHaveLength(12_345)
    expect(matches.map((match) => match.lineNumber)).toEqual(Array.from({ length: 12_345 }, (_, index) => index + 1))
  })

  async function openLocal() {
    const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const source: DiffSource = {
      kind: 'local', compareMode: 'directory', leftPath: join(root, 'left'), rightPath: join(root, 'right'),
    }
    const { sessionId } = await sessions.create(source, OPTIONS)
    return { search: new SearchService(sessions), sessionId }
  }

  async function searchLocal(text: string, options: Partial<ComparisonSearchQuery> = {}) {
    const { search, sessionId } = await openLocal()
    return run(search, sessionId, query(text, options))
  }

  async function writePair(name: string, left: string | Buffer, right: string) {
    await writeFile(join(root, 'left', name), left)
    await writeFile(join(root, 'right', name), right)
  }
})

describe('reading ahead', () => {
  // The most documents that were loaded at the same time, and the paths of the matches.
  async function searchFiles(sizesInMegabytes: Array<number | null>) {
    const documents = await Promise.all(sizesInMegabytes.map(async (size, index) => {
      const path = join(root, `${index}.txt`)
      if (size !== null) {
        const handle = await open(path, 'w')
        await handle.truncate(size * 1024 * 1024)
        await handle.close()
      }
      return { entryId: `${index}`, path, side: 'right', target: { kind: 'local', sessionId: 's', entryId: `${index}`, side: 'right' } }
    }))
    let active = 0
    let mostActive = 0
    const sessions = {
      listSearchDocuments: () => documents,
      resolveWatchPath: (target: { entryId: string }) => documents[Number(target.entryId)]!.path,
      createSearchReader: () => async (target: { entryId: string }) => {
        active += 1
        mostActive = Math.max(mostActive, active)
        // The first documents take the longest, so later ones overtake them.
        await new Promise((resolve) => setTimeout(resolve, target.entryId === '0' ? 20 : 2))
        active -= 1
        return 'needle'
      },
    } as unknown as DiffSessionService
    const matches = await run(new SearchService(sessions), 's', query('needle'))
    expect(matches.map((match) => match.entryId)).toEqual(documents.map((document) => document.entryId))
    return mostActive
  }

  it('reads many small files together', async () => {
    expect(await searchFiles(new Array(40).fill(0))).toBe(16)
  })

  it('reads huge files one at a time, also after small ones', async () => {
    expect(await searchFiles(new Array(8).fill(60))).toBe(1)
    expect(await searchFiles([0, 0, 0, 60, 60, 60, 60])).toBeLessThanOrEqual(4)
    expect(await searchFiles([65, 65])).toBe(1)
  })

  it('reads four files together when their size is unknown', async () => {
    expect(await searchFiles(new Array(20).fill(null))).toBe(4)
  })
})

describe('searching a git working tree', () => {
  it('reads head, index and worktree versions of the same file', async () => {
    const run_ = (...args: string[]) => git('git', args, { cwd: root, windowsHide: true })
    await run_('init', '-q')
    await run_('config', 'user.name', 'Test')
    await run_('config', 'user.email', 'test@example.com')
    await run_('config', 'core.autocrlf', 'false')
    await writeFile(join(root, 'file.txt'), 'token head\n')
    await run_('add', '.')
    await run_('commit', '-q', '-m', 'first')
    await writeFile(join(root, 'file.txt'), 'token index\n')
    await run_('add', '.')
    await writeFile(join(root, 'file.txt'), 'token worktree\n')
    await writeFile(join(root, 'new.txt'), 'token new\n')

    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, OPTIONS)
    const matches = await run(new SearchService(sessions), sessionId, query('token'))
    const contents = await Promise.all(matches.map(async (match) =>
      (await sessions.openDocument(match.target)).contents.trimEnd()))

    // Every preview equals the document that opening the match would show.
    expect(matches.map((match) => match.preview)).toEqual(contents)
    expect(new Set(contents)).toEqual(new Set(['token head', 'token index', 'token worktree', 'token new']))
    sessions.dispose(sessionId)
  })
})

describe('searching the changed lines of a git working tree', () => {
  const git_ = (...args: string[]) => git('git', args, { cwd: root, windowsHide: true })
  const write = (files: Record<string, string | Buffer>) =>
    Promise.all(Object.entries(files).map(([name, contents]) => writeFile(join(root, name), contents)))

  async function openChanges(head: Record<string, string | Buffer>, change: () => Promise<unknown>) {
    await git_('init', '-q')
    await git_('config', 'user.name', 'Test')
    await git_('config', 'user.email', 'test@example.com')
    await git_('config', 'core.autocrlf', 'false')
    await write(head)
    await git_('add', '.')
    await git_('commit', '-q', '-m', 'first')
    await change()
    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, OPTIONS)
    return { sessions, sessionId, search: new SearchService(sessions) }
  }

  it('finds the same with and without the check that skips files without the text', async () => {
    const lines = 'same\n'.repeat(20)
    const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, 'utf16le')
    const { sessions, sessionId, search } = await openChanges({
      'both.txt': 'word\nword head\n',
      'crlf.txt': 'word\r\nb\r\n',
      'data.bin': Buffer.from('word\0one'),
      'deleted.txt': 'word deleted\n',
      'none.txt': 'x\n',
      'old-name.txt': `${lines}word old\n`,
      'old-side.txt': 'word gone\nkeep\n',
      'utf16.txt': utf16('word\nx\n'),
    }, async () => {
      await rename(join(root, 'old-name.txt'), join(root, 'new-name.txt'))
      await write({ 'new-name.txt': `${lines}Word new\n`, 'both.txt': 'word\nword index\n' })
      await git_('add', '-A')
      await write({
        'both.txt': 'word\nword worktree\n',
        'crlf.txt': 'word\r\nswordfish\r\n',
        'data.bin': Buffer.from('word\0two'),
        'none.txt': 'y\n',
        'old-side.txt': 'keep\n',
        'untracked.txt': 'word untracked\n',
        'utf16.txt': utf16('word\nword y\n'),
      })
      await rm(join(root, 'deleted.txt'))
      if (process.platform !== 'win32') await symlink('word', join(root, 'link'))
    })
    // Git is asked about every file for a regular expression, so it shows what must be found.
    const both = async (scope: ComparisonSearchQuery['scope'], options: Partial<ComparisonSearchQuery> = {}) => {
      const [plain, regex] = await Promise.all([false, true].map((regex) =>
        poll(search, sessionId, query('word', { ...options, scope, regex }))))
      expect(plain).toEqual(regex)
      return summarize(plain!.matches)
    }
    // Only the other scopes ask Git, twice per file. "changed" looks at both sides.
    for (const options of [{ caseSensitive: true }, { wholeWord: true }, { caseSensitive: true, wholeWord: true }]) {
      await both('all', options)
      await both('changed', options)
    }

    await both('all')
    const [added, deleted] = [await both('added'), await both('deleted')]
    expect(new Set(added)).toEqual(new Set([
      'both.txt right 2:0-4', 'crlf.txt right 2:1-5', 'new-name.txt right 21:0-4', 'untracked.txt right 1:0-4',
    ]))
    expect(new Set(deleted)).toEqual(new Set([
      'both.txt left 2:0-4', 'deleted.txt left 1:0-4', 'old-name.txt left 21:0-4', 'old-side.txt left 1:0-4',
    ]))
    expect(new Set(await both('changed'))).toEqual(new Set([...added, ...deleted]))
    expect(await both('context')).toContain('crlf.txt right 1:0-4')
    sessions.dispose(sessionId)
  })

  it('asks Git only for the changed lines of files with the text', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `${index}.txt`)
    const all = (text: string) => Object.fromEntries(names.map((name) => [name, `${text}\n`]))
    const { sessions, sessionId, search } = await openChanges(all('old'), () =>
      write({ ...all('new'), '3.txt': 'rare\n' }))
    vi.mocked(spawn).mockClear()

    // Every file is listed twice, in "all" and in "unstaged".
    expect(summarize(await run(search, sessionId, query('rare', { scope: 'changed' }))))
      .toEqual(['3.txt right 1:0-4', '3.txt right 1:0-4'])
    expect(vi.mocked(spawn).mock.calls.filter(([, args]) => args.includes('diff'))).toHaveLength(2)
    sessions.dispose(sessionId)
  })
})

describe('searching the changed lines without a patch from Git', () => {
  const SCOPES = ['changed', 'added', 'deleted', 'context'] as const
  const summarizeScopes = async (search: SearchService, sessionId: string, options: Partial<ComparisonSearchQuery> = {}) =>
    Object.fromEntries(await Promise.all(SCOPES.map(async (scope) =>
      [scope, summarize(await run(search, sessionId, query('word', { ...options, scope })))])))

  async function openFolders(files: Record<string, [left: string | Buffer | null, right: string | Buffer | null]>) {
    for (const [index, side] of ['left', 'right'].entries()) {
      await mkdir(join(root, side))
      for (const [name, texts] of Object.entries(files)) {
        if (texts[index] !== null) await writeFile(join(root, side, name), texts[index]!)
      }
    }
    const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const { sessionId } = await sessions.create({
      kind: 'local', compareMode: 'directory', leftPath: join(root, 'left'), rightPath: join(root, 'right'),
    }, OPTIONS)
    return { sessions, sessionId, search: new SearchService(sessions) }
  }

  const FOLDER_FILES: Parameters<typeof openFolders>[0] = {
    'both.txt': ['word same\nword left\n', 'word same\nword right\n'],
    'left-only.txt': ['word\n', null],
    'right-only.txt': [null, 'x\nword'],
  }

  it('finds them in a folder compare, on both sides and in files of one side', async () => {
    const { search, sessionId } = await openFolders(FOLDER_FILES)
    expect(await summarizeScopes(search, sessionId)).toEqual({
      changed: ['both.txt left 2:0-4', 'both.txt right 2:0-4', 'left-only.txt left 1:0-4', 'right-only.txt right 2:0-4'],
      added: ['both.txt right 2:0-4', 'right-only.txt right 2:0-4'],
      deleted: ['both.txt left 2:0-4', 'left-only.txt left 1:0-4'],
      context: ['both.txt left 1:0-4', 'both.txt right 1:0-4'],
    })
  })

  it('offers nothing to replace in them, and marks them for the message', async () => {
    const { search, sessionId } = await openFolders(FOLDER_FILES)
    for (const scope of SCOPES) {
      const matches = await run(search, sessionId, query('word', { scope }))
      expect(matches.every((match) => match.withoutGitPatch)).toBe(true)
      expect(await search.previewReplace({ sessionId, query: query('word', { scope }), replacement: 'owl' }))
        .toEqual({ files: [], totalMatches: 0, readOnlyPaths: [] })
    }
    expect((await run(search, sessionId, query('word'))).some((match) => match.withoutGitPatch)).toBe(false)
  })

  it('finds them in a GitHub compare with several hunks', async () => {
    vi.stubGlobal('fetch', async () => new Response([
      'diff --git a/file.txt b/file.txt',
      '--- a/file.txt',
      '+++ b/file.txt',
      '@@ -10,3 +10,3 @@',
      ' word same',
      '-word old',
      '+word new',
      ' tail',
      '@@ -50,2 +50,3 @@',
      ' head',
      '+word added',
      ' tail',
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1 @@',
      '+word',
      '',
    ].join('\n')))
    try {
      const sessions = new DiffSessionService({ localProvider: new LocalProvider(), githubProvider: new GithubProvider() })
      const { sessionId } = await sessions.create({
        kind: 'githubCompare', owner: 'o', repo: 'r', baseRef: 'a', headRef: 'b', notation: 'threeDot',
        url: 'https://github.com/o/r/compare/a...b',
      }, OPTIONS)
      // The text holds the hunk headers too, so the line numbers are not those of the file.
      expect(await summarizeScopes(new SearchService(sessions), sessionId)).toEqual({
        changed: ['file.txt left 3:0-4', 'file.txt right 3:0-4', 'file.txt right 8:0-4', 'new.txt right 2:0-4'],
        added: ['file.txt right 3:0-4', 'file.txt right 8:0-4', 'new.txt right 2:0-4'],
        deleted: ['file.txt left 3:0-4'],
        context: ['file.txt left 2:0-4', 'file.txt right 2:0-4'],
      })
      // Neither the headers nor the empty lines between two hunks are lines of the file.
      for (const scope of SCOPES) {
        expect(await run(new SearchService(sessions), sessionId, query('^@@|^$', { regex: true, scope }))).toEqual([])
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('names the files that are too big or too complex, or have single CR line breaks', async () => {
    const lines = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${index}\n`).join('')
    const { search, sessionId } = await openFolders({
      // The search leaves out files over 1 MB that are on both sides, whatever the scope.
      'big.txt': [`word\n${lines('left', 150_000)}`, null],
      'complex.txt': [`word\n${lines('a', 60_000)}`, `word\n${lines('b', 60_000)}`],
      'cr.txt': ['word\ra\n', 'word\rb\n'],
      'other-big.txt': [null, lines('right', 150_000)],
      'small.txt': ['word\n', 'x\n'],
    })
    const { matches, error } = await poll(search, sessionId, query('word', { scope: 'changed' }))
    expect(summarize(matches)).toEqual(['small.txt left 1:0-4'])
    expect(error).toBe('big.txt and 2 more files could not be searched in this scope.')
  }, 60_000)

  it('counts a renamed file once in the message', async () => {
    vi.stubGlobal('fetch', async () => new Response([
      'diff --git a/old.txt b/new.txt', 'similarity index 60%', 'rename from old.txt', 'rename to new.txt',
      '--- a/old.txt', '+++ b/new.txt', '@@ -1,2 +1,2 @@', ' word\rsame', '-word a', '+word b', '',
    ].join('\n')))
    try {
      const sessions = new DiffSessionService({ localProvider: new LocalProvider(), githubProvider: new GithubProvider() })
      const { sessionId } = await sessions.create({
        kind: 'githubCommit', owner: 'o', repo: 'r', commitRef: 'a', url: 'https://github.com/o/r/commit/a',
      }, OPTIONS)
      expect(await poll(new SearchService(sessions), sessionId, query('word', { scope: 'changed' })))
        .toEqual({ matches: [], error: 'new.txt could not be searched in this scope.' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('does not use lines of another version of the file', async () => {
    const { sessions, search, sessionId } = await openFolders({ 'a.txt': ['word\nx\n', 'word\ny\n'] })
    const open = sessions.openEntryForSearch.bind(sessions)
    vi.spyOn(sessions, 'openEntryForSearch').mockImplementation(async (...args) => {
      const diff = await open(...args)
      return { ...diff, text: { ...diff.text!, rightText: `new line\n${diff.text!.rightText}` } }
    })
    expect(await poll(search, sessionId, query('word', { scope: 'context' }))).toMatchObject({
      matches: [{ side: 'left' }], error: 'a.txt could not be searched in this scope.',
    })
  })

  it('frees the lines of a file after its last document, and lets a small search pass a slow one', async () => {
    const slow = (prefix: string) => `word\n${Array.from({ length: 60_000 }, (_, index) => `${prefix}${index}\n`).join('')}`
    const { search, sessionId, sessions } = await openFolders({
      'slow.txt': [slow('a'), slow('b')],
      'tiny.txt': ['word\n', 'x\n'],
    })
    const changed = query('word', { scope: 'changed' })
    const { jobId } = search.start({ sessionId, query: { ...changed, pathFilter: 'slow.txt' } })
    expect(await run(search, sessionId, { ...changed, pathFilter: 'tiny.txt' })).toHaveLength(1)
    expect(search.poll(jobId).done).toBe(false)
    search.cancel(jobId)

    const entryId = sessions.listEntries(sessionId).find((entry) => entry.path === 'tiny.txt')!.id
    const documents = sessions.listSearchDocuments(sessionId).filter((document) => document.entryId === entryId)
    const open = vi.spyOn(sessions, 'openEntryForSearch')
    const lines = createPatchlessLines(sessions, sessionId, documents, () => false)
    for (const [document, calls] of [[documents[0]!, 1], [documents[1]!, 1], [documents[0]!, 2]] as const) {
      await lines.find(document, 'word\n')
      lines.release(entryId)
      expect(open).toHaveBeenCalledTimes(calls)
    }
  }, 30_000)
})

describe('searching and replacing', () => {
  const git_ = (...args: string[]) => git('git', args, { cwd: root, windowsHide: true })

  it('finds matches on both sides of a commit', async () => {
    await git_('init', '-q')
    await git_('config', 'user.name', 'Test')
    await git_('config', 'user.email', 'test@example.com')
    await git_('config', 'core.autocrlf', 'false')
    await writeFile(join(root, 'file.txt'), 'token old\n')
    await git_('add', '.')
    await git_('commit', '-q', '-m', 'first')
    await writeFile(join(root, 'file.txt'), 'token new\n')
    await git_('commit', '-q', '-am', 'second')
    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'commit', commitRef: 'HEAD' },
    }, OPTIONS)

    const matches = await run(new SearchService(sessions), sessionId, query('token'))

    expect(matches.map((match) => match.preview).sort()).toEqual(['token new', 'token old'])
    sessions.dispose(sessionId)
  })

  it('previews exactly the files that a replace would change', async () => {
    await mkdir(join(root, 'left'))
    await mkdir(join(root, 'right'))
    for (const [name, left, right] of [['a.txt', 'cat\n', 'dog\n'], ['b.txt', 'none\n', 'Cat cat\n'], ['c.txt', 'x\n', 'y\n']]) {
      await writeFile(join(root, 'left', name!), left!)
      await writeFile(join(root, 'right', name!), right!)
    }
    const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const { sessionId } = await sessions.create({
      kind: 'local', compareMode: 'directory', leftPath: join(root, 'left'), rightPath: join(root, 'right'),
    }, OPTIONS)
    const search = new SearchService(sessions)
    const preview = async (options: Partial<ComparisonSearchQuery>) =>
      (await search.previewReplace({ sessionId, query: query('cat', options), replacement: 'owl' }))
        .files.map((file) => [file.path, file.matchCount, file.after])

    expect(await preview({})).toEqual([['a.txt', 1, 'owl\n'], ['b.txt', 2, 'owl owl\n']])
    expect(await preview({ caseSensitive: true })).toEqual([['a.txt', 1, 'owl\n'], ['b.txt', 1, 'Cat owl\n']])
    expect(await preview({ text: '^c.t$', regex: true })).toEqual([['a.txt', 1, 'owl\n']])
    expect(await preview({ text: 'missing' })).toEqual([])
  })

  // Every value is the text in HEAD, in the index and in the working tree.
  async function openWorkingTree(files: Record<string, [head: string | null, index: string | null, worktree: string]>) {
    await git_('init', '-q')
    await git_('config', 'user.name', 'Test')
    await git_('config', 'user.email', 'test@example.com')
    await git_('config', 'core.autocrlf', 'false')
    for (const version of [0, 1, 2]) {
      for (const [name, texts] of Object.entries(files)) {
        if (texts[version] !== null) await writeFile(join(root, name), texts[version]!)
      }
      if (version < 2) await git_('add', '.')
      if (version === 0) await git_('commit', '-q', '-m', 'first')
    }
    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, OPTIONS)
    const journal = new OperationJournal(await mkdtemp(join(root, '.git', 'journal-')))
    const search = new SearchService(sessions, new DocumentService(sessions), journal)
    const replaceAll = async (searchQuery: ComparisonSearchQuery, replacement: string) => {
      const request = { sessionId, query: searchQuery, replacement }
      const { files } = await search.previewReplace(request)
      return search.replaceAll({
        ...request, documents: files.map((file) => ({ target: file.target, expectedRevision: file.revision })),
      })
    }
    const texts = async () => Object.fromEntries(await Promise.all(Object.keys(files).map(async (name) => [name, [
      await git_('show', `:${name}`).then(({ stdout }) => stdout, () => null),
      await readFile(join(root, name), 'utf8'),
    ]])))
    const undo = () => new PartialApplyService(sessions, journal).undoLast(sessionId)
    return { sessions, sessionId, search, replaceAll, texts, undo }
  }

  it.each(['all', 'changed'] as const)('replaces in every kind of working tree file, writes each once and undoes it (%s)', async (scope) => {
    const { sessions, sessionId, replaceAll, texts, undo } = await openWorkingTree({
      'both.txt': ['cat head\n', 'cat index\n', 'cat worktree\n'],
      'staged.txt': ['cat head\n', 'cat staged\n', 'cat staged\n'],
      'unstaged.txt': ['cat head\n', 'cat head\n', 'cat unstaged\n'],
      'new.txt': [null, null, 'cat new\n'],
    })
    const before = await texts()

    expect(await replaceAll(query('cat', { scope }), 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toEqual({
      'both.txt': ['owl index\n', 'owl worktree\n'],
      'staged.txt': ['owl staged\n', 'owl staged\n'],
      'unstaged.txt': ['cat head\n', 'owl unstaged\n'],
      // A replace in changed lines needs a patch from Git.
      'new.txt': [null, scope === 'all' ? 'owl new\n' : 'cat new\n'],
    })
    await undo()
    expect(await texts()).toEqual(before)
    sessions.dispose(sessionId)
  })

  it('undoes a replace that made a file or its staged version equal to the last commit', async () => {
    const { sessions, sessionId, replaceAll, texts, undo } = await openWorkingTree({
      'a.txt': ['owl\n', 'owl\n', 'cat\n'],
      'b.txt': ['x\n', 'x\n', 'cat b\n'],
      'c.txt': ['owl\n', 'cat\n', 'cat c\n'],
    })
    const before = await texts()

    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    await undo()
    expect(await texts()).toEqual(before)
    sessions.dispose(sessionId)
  })

  it('undoes a replace that removed the text behind the last line break', async () => {
    const { sessions, sessionId, replaceAll, texts, undo } = await openWorkingTree({
      'a.txt': ['x\n', 'x\n', 'prefix\ncat'],
    })
    expect(await replaceAll(query('cat'), '')).toMatchObject({ ok: true })
    expect(await texts()).toEqual({ 'a.txt': ['x\n', 'prefix\n'] })
    await undo()
    expect(await texts()).toEqual({ 'a.txt': ['x\n', 'prefix\ncat'] })
    sessions.dispose(sessionId)
  })

  it.skipIf(process.platform === 'win32')('replaces in ordinary files next to a link', async () => {
    const { sessions, sessionId, replaceAll, texts } = await openWorkingTree({ 'a.txt': ['x\n', 'x\n', 'cat\n'] })
    await symlink('a.txt', join(root, 'link'))
    await sessions.refresh(sessionId)
    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toEqual({ 'a.txt': ['x\n', 'owl\n'] })
    sessions.dispose(sessionId)
  })

  it.skipIf(process.platform === 'win32')('leaves a staged link and a staged submodule alone', async () => {
    const { sessions, sessionId, replaceAll, texts } = await openWorkingTree({
      'a.txt': ['x\n', 'x\n', 'cat\n'], 'cat.txt': ['x\n', 'x\n', 'x\n'],
    })
    await symlink('cat.txt', join(root, 'link'))
    await git_('init', '-q', 'cat-module')
    await git_('-C', 'cat-module', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'first')
    await git_('add', 'link', 'cat-module')
    const links = (await git_('ls-files', '--stage', 'link', 'cat-module')).stdout
    await sessions.refresh(sessionId)

    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    expect((await texts())['a.txt']).toEqual(['x\n', 'owl\n'])
    expect((await git_('ls-files', '--stage', 'link', 'cat-module')).stdout).toBe(links)
    sessions.dispose(sessionId)
  })

  it('replaces in other files when a file has replaced a folder with staged files', async () => {
    const { sessions, sessionId, replaceAll } = await openWorkingTree({ 'a.txt': ['x\n', 'x\n', 'cat\n'] })
    await mkdir(join(root, 'd'))
    await writeFile(join(root, 'd', 'b.txt'), 'cat\n')
    await git_('add', 'd')
    await rm(join(root, 'd'), { recursive: true })
    await writeFile(join(root, 'd'), 'x\n')
    await sessions.refresh(sessionId)

    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('owl\n')
    sessions.dispose(sessionId)
  })

  it('does not create a file that is missing on disk', async () => {
    const { sessions, sessionId, search } = await openWorkingTree({ 'a.txt': ['x\n', 'x\n', 'x\n'], 'b.txt': [null, 'y', 'y'] })
    await rm(join(root, 'b.txt'))
    await sessions.refresh(sessionId)
    const { files } = await search.previewReplace({ sessionId, query: query('^$', { regex: true }), replacement: 'owl' })
    expect(files.filter((file) => file.target.kind === 'gitWorktree')).toEqual([])
    sessions.dispose(sessionId)
  })

  it('keeps mixed line endings in the file and its staged version, also with undo', async () => {
    const { sessions, sessionId, replaceAll, texts, undo } = await openWorkingTree({
      'a.txt': ['x\n', 'a\r\ncat\nb\r\n', 'a\r\ncat\nc\r\n'],
      // Without "cat" the two line endings become one CRLF.
      'b.txt': ['x\n', 'a\rcat\nb', 'a\rcat\nc'],
    })
    const before = await texts()
    for (const [replacement, a, b] of [['owl', 'a\r\nowl\n', 'a\rowl\n'], ['', 'a\r\n\n', 'a\r\n']] as const) {
      expect(await replaceAll(query('cat'), replacement)).toMatchObject({ ok: true })
      expect(await texts()).toEqual({ 'a.txt': [`${a}b\r\n`, `${a}c\r\n`], 'b.txt': [`${b}b`, `${b}c`] })
      await undo()
      expect(await texts()).toEqual(before)
    }
    sessions.dispose(sessionId)
  })

  it('leaves a tracked file alone in which Git sees no difference', async () => {
    const { sessions, sessionId, replaceAll, search, texts } = await openWorkingTree({
      'a.txt': ['cat 1\ncat 2\n', 'cat 1\ncat 2\n', 'cat 1\r\ncat 2\r\n'],
      'b.txt': ['cat\n', 'cat\n', 'cat b\n'],
    })
    await git_('config', 'core.autocrlf', 'true')
    const changed = query('cat', { scope: 'changed' })
    expect((await run(search, sessionId, changed)).filter((match) => match.path === 'a.txt')).toEqual([])
    expect(await replaceAll(changed, 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toMatchObject({ 'a.txt': [expect.anything(), 'cat 1\r\ncat 2\r\n'], 'b.txt': ['cat\n', 'owl b\n'] })
    sessions.dispose(sessionId)
  })

  it('finds and replaces in the changed lines of a file with lone CR line endings', async () => {
    const { sessions, sessionId, search, replaceAll, texts } = await openWorkingTree({
      'a.txt': ['a\rcat\nx\ncat\ny\n', 'a\rcat\nx\ncat\ny\n', 'a\rcat\nx\ncat 2\ny\n'],
    })
    const changed = query('cat', { scope: 'added' })
    expect((await run(search, sessionId, changed)).map((match) => match.preview)).toContain('cat 2')
    expect((await run(search, sessionId, changed)).map((match) => match.preview)).not.toContain('cat')
    expect(await replaceAll(changed, 'owl')).toMatchObject({ ok: true })
    expect((await texts())['a.txt']![1]).toBe('a\rcat\nx\nowl 2\ny\n')
    sessions.dispose(sessionId)
  })

  it('reports a finished replace as done although the refresh after it fails', async () => {
    const { sessions, sessionId, replaceAll, texts } = await openWorkingTree({ 'a.txt': ['x\n', 'x\n', 'cat\n'] })
    vi.spyOn(sessions, 'refresh').mockRejectedValue(new Error('Git is busy'))
    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toEqual({ 'a.txt': ['x\n', 'owl\n'] })
    sessions.dispose(sessionId)
  })

  it('skips read-only files and names them', async () => {
    const { sessions, sessionId, search, replaceAll, texts } = await openWorkingTree({
      'a.txt': ['x\n', 'x\n', 'cat\n'], 'locked.txt': ['x\n', 'cat staged\n', 'cat\n'], 'other.txt': ['x\n', 'x\n', 'dog\n'],
    })
    for (const name of ['locked.txt', 'other.txt']) await chmod(join(root, name), 0o444)
    const preview = await search.previewReplace({ sessionId, query: query('cat'), replacement: 'owl' })
    expect(preview.files.map((file) => file.path)).toEqual(['a.txt'])
    expect(preview.readOnlyPaths).toEqual(['locked.txt'])
    expect(await replaceAll(query('cat'), 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toMatchObject({ 'a.txt': ['x\n', 'owl\n'], 'locked.txt': ['cat staged\n', 'cat\n'] })
    for (const name of ['locked.txt', 'other.txt']) await chmod(join(root, name), 0o644)
    sessions.dispose(sessionId)
  })

  it('replaces in all lines that the search lists for a scope', async () => {
    const { sessions, sessionId, search, replaceAll, texts } = await openWorkingTree({
      'a.txt': ['cat\n', 'dog\n', 'cat\n'],
    })
    const added = query('cat', { scope: 'added' })
    expect(summarize(await run(search, sessionId, added))).toEqual(['a.txt right 1:0-3'])

    expect(await replaceAll(added, 'owl')).toMatchObject({ ok: true })
    expect(await texts()).toEqual({ 'a.txt': ['dog\n', 'owl\n'] })
    sessions.dispose(sessionId)
  })
})

function query(text: string, options: Partial<ComparisonSearchQuery> = {}): ComparisonSearchQuery {
  return { text, caseSensitive: false, wholeWord: false, regex: false, scope: 'all', pathFilter: '', ...options }
}

function summarize(matches: SearchMatch[]) {
  return matches
    .map((match) => `${match.path} ${match.side} ${match.lineNumber}:${match.startColumn}-${match.endColumn}`)
    .sort()
}

async function run(search: SearchService, sessionId: string, searchQuery: ComparisonSearchQuery) {
  const { matches, error } = await poll(search, sessionId, searchQuery)
  expect(error).toBeNull()
  return matches
}

async function poll(search: SearchService, sessionId: string, searchQuery: ComparisonSearchQuery) {
  const { jobId } = search.start({ sessionId, query: searchQuery })
  const matches: SearchMatch[] = []
  while (true) {
    const batch = search.poll(jobId)
    matches.push(...batch.matches)
    if (batch.done) {
      expect(batch.scannedDocuments).toBe(batch.totalDocuments)
      expect(batch.totalMatches).toBe(matches.length)
      return { matches, error: batch.error }
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

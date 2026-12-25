import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ComparisonSearchQuery, SearchMatch } from '../../../src/lib/search-types'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { DocumentService } from '../documents/document-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { OperationJournal } from '../review/operation-journal'
import { PartialApplyService } from '../review/partial-apply-service'
import { SearchService } from './search-service'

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

  it.each(['all', 'changed'] as const)('replaces in every kind of working tree file, writes each once and undoes it (%s)', async (scope) => {
    await git_('init', '-q')
    await git_('config', 'user.name', 'Test')
    await git_('config', 'user.email', 'test@example.com')
    await git_('config', 'core.autocrlf', 'false')
    const names = ['both.txt', 'staged.txt', 'unstaged.txt']
    for (const name of names) await writeFile(join(root, name), 'cat head\n')
    await git_('add', '.')
    await git_('commit', '-q', '-m', 'first')
    await writeFile(join(root, 'both.txt'), 'cat index\n')
    await writeFile(join(root, 'staged.txt'), 'cat staged\n')
    await git_('add', '.')
    await writeFile(join(root, 'both.txt'), 'cat worktree\n')
    await writeFile(join(root, 'unstaged.txt'), 'cat unstaged\n')
    await writeFile(join(root, 'new.txt'), 'cat new\n')
    const texts = async () => ({
      worktree: await Promise.all([...names, 'new.txt'].map((name) => readFile(join(root, name), 'utf8'))),
      index: await Promise.all(names.map(async (name) => (await git_('show', `:${name}`)).stdout)),
    })
    const before = await texts()

    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, OPTIONS)
    const journal = new OperationJournal(await mkdtemp(join(root, '.git', 'journal-')))
    const search = new SearchService(sessions, new DocumentService(sessions), journal)
    const request = { sessionId, query: query('cat', { scope }), replacement: 'owl' }
    // The panel only sends the files that can be written.
    const files = (await search.previewReplace(request)).files.filter((file) => file.target.kind !== 'scratch')
    const result = await search.replaceAll({
      ...request, documents: files.map((file) => ({ target: file.target, expectedRevision: file.revision })),
    })

    expect(result).toMatchObject({ ok: true })
    // An untracked file has no patch and so no changed lines.
    const untracked = scope === 'all' ? 'owl new\n' : 'cat new\n'
    expect(await texts()).toEqual({
      worktree: ['owl worktree\n', 'owl staged\n', 'owl unstaged\n', untracked],
      index: ['owl index\n', 'owl staged\n', 'cat head\n'],
    })
    await new PartialApplyService(sessions, journal).undoLast(sessionId)
    expect(await texts()).toEqual(before)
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
  const { jobId } = search.start({ sessionId, query: searchQuery })
  const matches: SearchMatch[] = []
  while (true) {
    const batch = search.poll(jobId)
    expect(batch.error).toBeNull()
    matches.push(...batch.matches)
    if (batch.done) {
      expect(batch.scannedDocuments).toBe(batch.totalDocuments)
      expect(batch.totalMatches).toBe(matches.length)
      return matches
    }
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

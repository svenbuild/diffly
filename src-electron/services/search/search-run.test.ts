import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ComparisonSearchQuery, SearchMatch } from '../../../src/lib/search-types'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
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

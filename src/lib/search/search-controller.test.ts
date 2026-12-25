import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import type { ComparisonSearchQuery, SearchBatch, SearchMatch } from '../search-types'
import { documentWorkspace, type WorkspaceDocumentState } from '../workspace/document-store'
import { matchInEntries, SearchController } from './search-controller'
import { comparisonSearch } from './search-store'

const batches: SearchMatch[][] = []

vi.mock('../api', () => ({
  startComparisonSearch: async () => ({ jobId: 'job' }),
  pollComparisonSearch: async (): Promise<SearchBatch> => ({
    matches: batches.shift() ?? [],
    scannedDocuments: 0, totalDocuments: 0, totalMatches: 0, done: batches.length === 0, cancelled: false, error: null,
  }),
  cancelComparisonSearch: async () => undefined,
}))

const query: ComparisonSearchQuery = {
  text: 'auth', caseSensitive: false, wholeWord: false, regex: false, scope: 'all', pathFilter: '',
}

async function draftPaths(change: Partial<ComparisonSearchQuery>) {
  await new SearchController().start('session', { ...query, ...change })
  return get(comparisonSearch).results.map((match) => `${match.path}:${match.lineNumber}:${match.startColumn}`)
}

beforeEach(() => {
  const documents = new Map(['a.ts', 'src/b.ts', 'src/deep/c.js'].map((path) => [path, {
    id: path,
    dirty: true,
    contents: 'first\nthe auth line',
    document: {
      displayPath: path,
      target: { kind: 'local', sessionId: 'session', entryId: path, side: 'right' },
    },
  } as unknown as WorkspaceDocumentState]))
  documentWorkspace.set({ mode: 'edit', activeDocumentId: null, documents, recoveredDrafts: [], loading: false })
})

describe('search in unsaved files', () => {
  it('finds the unsaved text', async () => {
    expect(await draftPaths({})).toEqual(['a.ts:2:4', 'src/b.ts:2:4', 'src/deep/c.js:2:4'])
  })

  it('uses the same path filter as the search in saved files', async () => {
    expect(await draftPaths({ pathFilter: '*.ts, *.js' })).toEqual(['a.ts:2:4'])
    expect(await draftPaths({ pathFilter: 'src/*.ts' })).toEqual(['src/b.ts:2:4'])
    expect(await draftPaths({ pathFilter: 'src/**/*.js' })).toEqual(['src/deep/c.js:2:4'])
    expect(await draftPaths({ pathFilter: 'src' })).toEqual([])
  })

  it('shows why a regular expression cannot be used', async () => {
    await new SearchController().start('session', { ...query, text: '(', regex: true })
    expect(get(comparisonSearch).running).toBe(false)
    expect(get(comparisonSearch).error).toBeTruthy()
  })
})

describe('results of a git working tree', () => {
  const match = (scope: string, preview: string, change: Partial<SearchMatch> = {}): SearchMatch => {
    const entryId = `git:${scope}::a.ts`
    return {
      id: `${entryId}:right:3:4`, entryId, path: 'a.ts', side: 'right', lineNumber: 3, startColumn: 4, endColumn: 8, preview,
      target: { kind: scope === 'staged' ? 'gitIndex' : 'gitWorktree', sessionId: 'session', entryId },
      ...change,
    }
  }
  const entries = (...scopes: string[]) => scopes.map((scope) => ({ diffEntryId: `git:${scope}::a.ts` }))

  async function search(found: SearchMatch[], documents = new Map<string, WorkspaceDocumentState>()) {
    vi.stubGlobal('window', { setTimeout })
    documentWorkspace.update((state) => ({ ...state, documents }))
    // One batch per match, as a twin can come later.
    batches.push(...found.map((item) => [item]))
    await new SearchController().start('session', query)
    vi.unstubAllGlobals()
    return get(comparisonSearch).results
  }

  it('shows the same line of the same file once and opens it in the current tab', async () => {
    const all = match('all', 'the auth line')
    const staged = match('staged', 'the auth line')
    const results = await search([all, staged])
    expect(results).toHaveLength(1)
    expect(matchInEntries(results[0]!, entries('all'))).toMatchObject({ entryId: all.entryId, target: all.target })
    expect(matchInEntries(results[0]!, entries('staged'))).toMatchObject({ entryId: staged.entryId, target: staged.target })
    expect(matchInEntries(results[0]!, entries('unstaged'))).toBe(results[0])
  })

  it('leaves out the saved text of a file with unsaved text in every scope', async () => {
    const all = match('all', 'the auth line')
    const open = {
      id: 'worktree:session:git:all::a.ts', dirty: true, contents: 'nothing',
      document: { displayPath: 'a.ts', target: all.target },
    } as unknown as WorkspaceDocumentState
    const staged = match('staged', 'the auth line')
    expect(await search([all, match('unstaged', 'the auth line'), staged], new Map([[open.id, open]]))).toEqual([staged])
  })

  it('does not join a line with the unsaved copy of an old version', async () => {
    const all = match('all', 'the auth line')
    const copy = {
      id: 'copy', dirty: true, contents: '\n\nthe auth line',
      document: {
        displayPath: 'a.ts',
        target: { kind: 'scratch', sourceSessionId: 'session', sourceEntryId: all.entryId, sourceSide: 'left' },
      },
    } as unknown as WorkspaceDocumentState
    const results = await search([all], new Map([[copy.id, copy]]))
    expect(results.map((result) => [result.side, result.target.kind])).toEqual([['left', 'scratch'], ['right', 'gitWorktree']])
  })

  it('shows versions with different text, sides, lines or columns', async () => {
    const results = await search([
      match('all', 'the auth line'),
      match('staged', 'the auth word'),
      match('all', 'the auth line', { side: 'left' }),
      match('all', 'the auth line', { lineNumber: 4 }),
      match('all', 'the auth line', { startColumn: 5 }),
      match('all', 'the auth line', { path: 'b.ts' }),
    ])
    expect(results).toHaveLength(6)
  })
})

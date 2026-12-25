import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import type { ComparisonSearchQuery } from '../search-types'
import { documentWorkspace, type WorkspaceDocumentState } from '../workspace/document-store'
import { SearchController } from './search-controller'
import { comparisonSearch } from './search-store'

vi.mock('../api', () => ({
  startComparisonSearch: async () => ({ jobId: 'job' }),
  pollComparisonSearch: async () => ({
    matches: [], scannedDocuments: 0, totalDocuments: 0, totalMatches: 0, done: true, cancelled: false, error: null,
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

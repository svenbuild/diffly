import { get } from 'svelte/store'
import { cancelComparisonSearch, pollComparisonSearch, startComparisonSearch } from '../api'
import type { ComparisonSearchQuery, SearchMatch } from '../search-types'
import type { DirectoryEntryResult } from '../types'
import type { DocumentTarget } from '../workspace-types'
import { documentWorkspace, workspaceDocumentId } from '../workspace/document-store'
import { createSearchMatcher, pathMatchesFilter } from './search-matcher'
import { comparisonSearch, type SearchResult } from './search-store'

export class SearchController {
  private generation = 0

  async start(sessionId: string, query: ComparisonSearchQuery) {
    const cancellation = this.cancel()
    const generation = this.generation
    await cancellation
    if (generation !== this.generation) return
    comparisonSearch.set({
      open: true,
      query,
      jobId: null,
      results: [],
      selectedIndex: -1,
      running: true,
      scannedDocuments: 0,
      totalDocuments: 0,
      totalMatches: 0,
      error: null,
    })
    try {
      const results = draftMatches(query)
      comparisonSearch.update((state) => ({ ...state, results }))
      const { jobId } = await startComparisonSearch({ sessionId, query })
      if (generation !== this.generation) {
        await cancelComparisonSearch(jobId).catch(() => undefined)
        return
      }
      comparisonSearch.update((state) => ({ ...state, jobId }))
      await this.poll(jobId, generation)
    } catch (error) {
      if (generation !== this.generation) return
      comparisonSearch.update((state) => ({
        ...state,
        running: false,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }

  async cancel() {
    const current = get(comparisonSearch)
    this.generation += 1
    comparisonSearch.update((state) => ({ ...state, jobId: null, running: false }))
    if (current.jobId && current.running) {
      await cancelComparisonSearch(current.jobId).catch(() => undefined)
    }
  }

  close() {
    void this.cancel()
    comparisonSearch.update((state) => ({ ...state, open: false }))
  }

  select(index: number) {
    comparisonSearch.update((state) => ({
      ...state,
      selectedIndex: Math.max(0, Math.min(index, state.results.length - 1)),
    }))
  }

  next(direction: 1 | -1) {
    const state = get(comparisonSearch)
    if (state.results.length === 0) return
    const selectedIndex = (state.selectedIndex + direction + state.results.length) % state.results.length
    this.select(selectedIndex)
  }

  private async poll(jobId: string, generation: number) {
    const shown = new Map(get(comparisonSearch).results.map((result) => [lineKey(result), result]))
    while (generation === this.generation) {
      const batch = await pollComparisonSearch(jobId)
      if (generation !== this.generation) return
      const dirtyKeys = new Set(
        Array.from(get(documentWorkspace).documents.values())
          .filter((item) => item.dirty)
          .map((item) => documentKey(item.document.target, item.document.displayPath)),
      )
      const added: SearchResult[] = []
      for (const match of batch.matches) {
        if (dirtyKeys.has(documentKey(match.target, match.path))) continue
        const key = lineKey(match)
        const twin = shown.get(key)
        if (twin) {
          (twin.twins ??= []).push(match)
        } else {
          shown.set(key, match)
          added.push(match)
        }
      }
      comparisonSearch.update((state) => ({
        ...state,
        results: [...state.results, ...added],
        scannedDocuments: batch.scannedDocuments,
        totalDocuments: batch.totalDocuments,
        totalMatches: batch.totalMatches,
        running: !batch.done,
        error: batch.error,
      }))
      if (batch.done) return
      await new Promise<void>((resolve) => window.setTimeout(resolve, batch.matches.length > 0 ? 0 : 40))
    }
  }
}

/** Of a result and its twins, the one whose entry is in `entries`, the current tab. */
export function matchInEntries(result: SearchResult, entries: Array<Pick<DirectoryEntryResult, 'diffEntryId'>>) {
  const ids = new Set(entries.map((entry) => entry.diffEntryId))
  return [result, ...result.twins ?? []].find((match) => ids.has(match.entryId)) ?? result
}

/** The same in the first tab whose diff shows the line: the open one if possible. */
export function matchInDiffs(result: SearchResult, shown: DirectoryEntryResult[], entries: DirectoryEntryResult[]) {
  const match = matchInEntries(result, shown)
  return [match, result, ...result.twins ?? []].find(({ entryId, side, lineNumber }) => {
    const patch = entries.find((entry) => entry.diffEntryId === entryId)?.diffPatchText ?? ''
    return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].some(([, left, leftCount = 1, right, rightCount = 1]) => {
      const [start, count] = (side === 'left' ? [left, leftCount] : [right, rightCount]).map(Number)
      return lineNumber >= start! && lineNumber < start! + count!
    })
  }) ?? match
}

/** A working tree file has one entry per scope, but only one text. */
function documentKey(target: DocumentTarget, path: string) {
  return target.kind === 'gitWorktree' ? `${target.sessionId}:${path}` : workspaceDocumentId(target)
}

/** A git working tree lists a file once per scope, so the same line can be found in each of them. */
function lineKey(match: SearchMatch) {
  return [match.path, match.side, match.lineNumber, match.startColumn, match.preview].join('\0')
}

function draftMatches(query: ComparisonSearchQuery): SearchResult[] {
  const results: SearchResult[] = []
  const matcher = createSearchMatcher(query)
  for (const item of get(documentWorkspace).documents.values()) {
    if (!item.dirty || !pathMatchesFilter(item.document.displayPath, query.pathFilter)) continue
    const lines = item.contents.split(/\r\n|\r|\n/)
    lines.forEach((line, index) => {
      for (const range of matcher(line)) {
        results.push({
          id: `draft:${item.id}:${index + 1}:${range.startColumn}`,
          entryId: targetEntryId(item.document.target),
          path: item.document.displayPath,
          target: item.document.target,
          side: targetSide(item.document.target),
          lineNumber: index + 1,
          startColumn: range.startColumn,
          endColumn: range.endColumn,
          preview: line.slice(0, 1000),
        })
      }
    })
  }
  return results
}

function targetSide(target: DocumentTarget) {
  if (target.kind === 'local') return target.side
  return target.kind === 'scratch' ? target.sourceSide : 'right'
}

function targetEntryId(target: SearchMatch['target']) {
  return target.kind === 'scratch' ? target.sourceEntryId : target.entryId
}

export const workspaceSearchController = new SearchController()

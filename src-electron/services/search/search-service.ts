import { randomUUID } from 'node:crypto'
import { access, constants, stat } from 'node:fs/promises'
import type {
  ApplyComparisonReplaceRequest,
  ComparisonSearchQuery,
  PreviewComparisonReplaceRequest,
  ReplaceAllPreview,
  SearchMatch,
  StartComparisonSearchRequest,
} from '../../../src/lib/search-types'
import type { EditableDocument } from '../../../src/lib/workspace-types'
import type { DiffSessionService, SearchDocumentDescriptor } from '../diff/diff-session-service'
import type { DocumentService } from '../documents/document-service'
import { NotARegularFileError } from '../documents/document-reader'
import { revisionsEqual } from '../documents/document-revision'
import type { OperationJournal } from '../review/operation-journal'
import { createPatchlessLines, hasGitPatch, type SearchLines } from './patchless-lines'
import { SearchJobStore, type SearchJob } from './search-job-store'
import { createSearchMatcher, createTextFilter, pathMatchesFilter, replaceSearchMatches } from '../../../src/lib/search/search-matcher'

const READ_AHEAD_DOCUMENTS = 16
const READ_AHEAD_BYTES = 64 * 1024 * 1024
// Git does not tell the size of an object in advance.
const UNKNOWN_DOCUMENT_BYTES = READ_AHEAD_BYTES / 4

export class SearchService {
  private readonly sessions: DiffSessionService
  private readonly documents: DocumentService | null
  private readonly journal: OperationJournal | null
  private readonly jobs = new SearchJobStore()

  constructor(sessions: DiffSessionService, documents: DocumentService | null = null, journal: OperationJournal | null = null) {
    this.sessions = sessions
    this.documents = documents
    this.journal = journal
  }

  start(request: StartComparisonSearchRequest) {
    const matcher = createSearchMatcher(request.query)
    const documents = this.sessions
      .listSearchDocuments(request.sessionId)
      .filter((document) => pathMatchesFilter(document.path, request.query.pathFilter))
      .filter((document) => sideMatchesScope(document.side, request.query.scope))
    const jobId = randomUUID()
    const job = this.jobs.add(jobId, documents.length)
    void this.run(job, request.sessionId, request.query, documents, matcher)
    return { jobId }
  }

  poll(jobId: string) {
    return this.jobs.poll(jobId)
  }

  cancel(jobId: string) {
    this.jobs.cancel(jobId)
  }

  async previewReplace(request: PreviewComparisonReplaceRequest): Promise<ReplaceAllPreview> {
    createSearchMatcher(request.query)
    const descriptors = writableSearchDocuments(this.sessions, request)
    const lineScopes = new Map<string, Promise<LineScopes>>()
    const files = []
    // The sides of a folder comparison have the same path.
    const readOnlyPaths = new Set<string>()
    let totalMatches = 0
    const readText = this.sessions.createSearchReader(request.sessionId)
    const mayMatch = createTextFilter(request.query)
    // Opening a document reads its revision, which costs far more than its text.
    const mayChange = this.loadInOrder(descriptors, async (descriptor) => {
      try {
        const contents = await readText(descriptor.target)
        return mayMatch(contents) &&
          replaceDocument(contents, request.query, request.replacement, descriptor.side, null).count > 0
      } catch {
        // openDocument below reports the reason.
        return true
      }
    })
    for await (const [descriptor, needsDocument] of mayChange) {
      if (!needsDocument) continue
      let document: EditableDocument
      try {
        document = await this.sessions.openDocument(descriptor.target)
      } catch (error) {
        if (error instanceof NotARegularFileError) continue
        throw error
      }
      // The file is missing on disk, and a replace must not create it.
      if (descriptor.target.kind === 'gitWorktree' && document.revision.modifiedNs === null) continue
      if (document.readOnly && descriptor.target.kind !== 'scratch') continue
      const allowed = request.query.scope === 'all'
        ? null
        : await Promise.all(descriptor.entryIds.map((entryId) =>
          getLineScopes(this.sessions, lineScopes, request.sessionId, entryId)))
      const result = replaceDocument(document.contents, request.query, request.replacement, descriptor.side, allowed)
      if (result.count === 0) continue
      // Its staged version comes later and stays as it is too.
      const skipped = descriptor.target.kind === 'gitIndex' && readOnlyPaths.has(descriptor.path)
      if (skipped || !await this.canWrite(descriptor.target)) {
        readOnlyPaths.add(descriptor.path)
        continue
      }
      totalMatches += result.count
      files.push({
        target: descriptor.target,
        path: descriptor.path,
        revision: document.revision,
        format: document.format,
        matchCount: result.count,
        before: document.contents,
        after: result.contents,
      })
    }
    return { files, totalMatches, readOnlyPaths: [...readOnlyPaths] }
  }

  async replaceAll(request: ApplyComparisonReplaceRequest) {
    if (!this.documents || !this.journal) throw new Error('Workspace replace is unavailable.')
    const preview = await this.previewReplace(request)
    const selected = new Map(request.documents.map((item) => [targetKey(item.target), item]))
    const files = preview.files.filter((file) => selected.has(targetKey(file.target)))
    if (files.length !== selected.size) throw new Error('One or more replace targets are stale or no longer match.')
    for (const file of files) {
      const expected = selected.get(targetKey(file.target))!.expectedRevision
      if (!revisionsEqual(file.revision, expected)) throw new Error('STALE_DOCUMENT')
    }
    const journalId = await this.journal.start({
      kind: 'replaceAll', sessionId: request.sessionId, entryId: null,
    }, { type: 'documents', documents: files.map(({ target, before, format }) => ({ target, contents: before, format })) })
    let result: Awaited<ReturnType<DocumentService['saveAll']>>
    try {
      result = await this.documents.saveAll({
        documents: files.map((file) => ({
          target: file.target, contents: file.after, expectedRevision: file.revision,
        })),
      })
      if (!result.ok) {
        await this.journal.fail(journalId)
        return result
      }
      const saved = result.value
      // A staged version is written after the file itself, whose revision contains its id too.
      const indexOids = new Map(files.flatMap((file, index) =>
        file.target.kind === 'gitIndex' ? [[file.path, saved[index]!.revision.indexOid]] : []))
      const documents = files.map((file, index) => {
        const { revision } = saved[index]!
        const indexOid = indexOids.get(file.path) ?? revision.indexOid
        return { target: file.target, contents: file.before, format: file.format, afterRevision: { ...revision, indexOid } }
      })
      await this.journal.complete(journalId, { type: 'documents', documents })
    } catch (error) {
      await this.journal.fail(journalId).catch(() => undefined)
      throw error
    }
    // The files are changed already. If this fails, the reload that follows in the window shows the reason.
    await this.sessions.refresh(request.sessionId).catch(() => undefined)
    return result
  }

  private async run(
    job: SearchJob,
    sessionId: string,
    query: ComparisonSearchQuery,
    documents: SearchDocumentDescriptor[],
    matcher: ReturnType<typeof createSearchMatcher>,
  ) {
    try {
      const readText = this.sessions.createSearchReader(sessionId)
      const mayMatch = createTextFilter(query)
      const lineScopes = new Map<string, Promise<LineScopes>>()
      const patchlessLines = createPatchlessLines(this.sessions, sessionId, documents, () => job.cancelled)
      const unsearchedPaths = new Map<string, string>()
      const load = async (descriptor: SearchDocumentDescriptor) => {
        try {
          const contents = await readText(descriptor.target)
          // Asking Git for the changed lines costs far more than this check.
          if (!mayMatch(contents)) return null
          if (query.scope === 'all') return { contents, allowed: null }
          if (hasGitPatch(this.sessions.getProviderEntry(sessionId, descriptor.entryId))) {
            return { contents, allowed: await getLineScopes(this.sessions, lineScopes, sessionId, descriptor.entryId) }
          }
          const allowed = await patchlessLines.find(descriptor, contents)
          return { contents, allowed, withoutGitPatch: true as const }
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) }
        } finally {
          patchlessLines.release(descriptor.entryId)
        }
      }

      for await (const [descriptor, loaded] of this.loadInOrder(documents, load)) {
        if (job.cancelled) return
        if (loaded?.error !== undefined) {
          job.error ??= loaded.error
        } else if (loaded?.withoutGitPatch && !loaded.allowed) {
          if (hasMatch(loaded.contents, matcher)) unsearchedPaths.set(descriptor.entryId, descriptor.path)
        } else if (loaded) {
          await this.collectMatches(job, query, descriptor, loaded.contents, loaded.allowed, matcher, loaded.withoutGitPatch)
        }
        job.scannedDocuments += 1
      }
      job.error = [job.error, unsearchedMessage(unsearchedPaths)].filter(Boolean).join(' ') || null
    } catch (error) {
      job.error ??= error instanceof Error ? error.message : String(error)
    } finally {
      job.done = true
    }
  }

  /**
   * Loads run ahead in parallel, results come in document order. The documents
   * between load and result stay below READ_AHEAD_BYTES, except for a single
   * larger one. `load` must not reject.
   */
  private async *loadInOrder<Document extends SearchDocumentDescriptor, Result>(
    documents: Document[],
    load: (document: Document) => Promise<Result>,
  ): AsyncGenerator<[Document, Result]> {
    let heldBytes = 0
    let resume: () => void = () => undefined
    let admitted = Promise.resolve()
    const start = (document: Document) => {
      const bytes = this.documentBytes(document.target)
      admitted = admitted.then(async () => {
        const size = await bytes
        while (heldBytes > 0 && heldBytes + size > READ_AHEAD_BYTES) {
          await new Promise<void>((resolve) => { resume = resolve })
        }
        heldBytes += size
      })
      return { bytes, result: admitted.then(() => load(document)) }
    }

    const loading: Array<ReturnType<typeof start>> = []
    let next = 0
    for (const document of documents) {
      while (loading.length < READ_AHEAD_DOCUMENTS && next < documents.length) {
        loading.push(start(documents[next]!))
        next += 1
      }
      const { bytes, result } = loading.shift()!
      yield [document, await result]
      const size = await bytes
      heldBytes -= size
      resume()
    }
  }

  /** A save replaces the file, which would also work for a read-only one. */
  private async canWrite(target: SearchDocumentDescriptor['target']) {
    const path = this.sessions.resolveWatchPath(target)
    return path === null || access(path, constants.W_OK).then(() => true, () => false)
  }

  private async documentBytes(target: SearchDocumentDescriptor['target']) {
    try {
      const path = this.sessions.resolveWatchPath(target)
      return path ? (await stat(path)).size : UNKNOWN_DOCUMENT_BYTES
    } catch {
      return UNKNOWN_DOCUMENT_BYTES
    }
  }

  private async collectMatches(
    job: SearchJob,
    query: ComparisonSearchQuery,
    descriptor: SearchDocumentDescriptor,
    contents: string,
    allowed: SearchLines | null,
    matcher: ReturnType<typeof createSearchMatcher>,
    withoutGitPatch?: true,
  ) {
    for (const line of iterateLines(contents)) {
      if (job.cancelled) return
      if (allowed && !lineAllowed(allowed, descriptor.side, line.patchLine, query.scope)) continue
      for (const match of matcher(line.text)) {
        const result: SearchMatch = {
          id: `${descriptor.entryId}:${descriptor.side}:${line.lineNumber}:${match.startColumn}`,
          entryId: descriptor.entryId,
          path: descriptor.path,
          target: descriptor.target,
          side: descriptor.side,
          lineNumber: line.lineNumber,
          startColumn: match.startColumn,
          endColumn: match.endColumn,
          preview: line.text.slice(0, 1000),
          ...(withoutGitPatch && { withoutGitPatch }),
        }
        job.matches.push(result)
        job.totalMatches += 1
        if (!this.jobs.hasCapacity(job)) await this.jobs.waitForCapacity(job)
      }
    }
  }
}

function hasMatch(contents: string, matcher: ReturnType<typeof createSearchMatcher>) {
  for (const line of iterateLines(contents)) {
    if (matcher(line.text).length > 0) return true
  }
  return false
}

/** `pathsByEntry` has one path per entry, although the sides of a renamed file have two. */
function unsearchedMessage(pathsByEntry: Map<string, string>) {
  // An untracked file has one entry per tab.
  const paths = new Set(pathsByEntry.values())
  const [first] = paths
  if (first === undefined) return null
  const others = paths.size === 1 ? '' : ` and ${paths.size - 1} more ${paths.size === 2 ? 'file' : 'files'}`
  return `${first}${others} could not be searched in this scope.`
}

/** Every document that a replace can write, once, with the ids of all entries that show it. */
function writableSearchDocuments(sessions: DiffSessionService, request: PreviewComparisonReplaceRequest) {
  const source = sessions.getSource(request.sessionId)
  // Next to files that can be written, a replace leaves the old versions alone.
  const skipScratch = source.kind === 'git' && source.selection.kind === 'workingTree'
  const writable = new Map<string, SearchDocumentDescriptor & { entryIds: string[] }>()
  for (const document of sessions.listSearchDocuments(request.sessionId)) {
    if (skipScratch && document.target.kind === 'scratch') continue
    if (!pathMatchesFilter(document.path, request.query.pathFilter)) continue
    if (!sideMatchesScope(document.side, request.query.scope)) continue
    // A working tree file is in the scope "all" and in "unstaged" or "untracked".
    const key = document.target.kind === 'gitWorktree' ? `worktree:${document.path}` : targetKey(document.target)
    const known = writable.get(key)
    if (known) known.entryIds.push(document.entryId)
    else writable.set(key, { ...document, entryIds: [document.entryId] })
  }
  return [...writable.values()]
}

function replaceDocument(
  contents: string,
  query: ComparisonSearchQuery,
  replacement: string,
  side: 'left' | 'right',
  scopes: LineScopes[] | null,
) {
  const parts = contents.split(/(\r\n|\r|\n)/)
  // As in Git's patch, where a lone CR does not end a line.
  let patchLine = 1
  let count = 0
  for (let index = 0; index < parts.length; index += 2) {
    if (!scopes || scopes.some((lines) => lineAllowed(lines, side, patchLine, query.scope))) {
      const result = replaceSearchMatches(parts[index] ?? '', query, replacement)
      parts[index] = result.contents
      count += result.count
    }
    if (parts[index + 1]?.endsWith('\n')) patchLine += 1
  }
  return { contents: parts.join(''), count }
}

function targetKey(target: SearchDocumentDescriptor['target']) {
  if (target.kind === 'scratch') return `scratch:${target.sourceSessionId}:${target.sourceEntryId}:${target.sourceSide}`
  return `${target.kind}:${target.sessionId}:${target.entryId}:${target.kind === 'local' ? target.side : ''}`
}

interface LineScopes {
  left: { changed: Set<number>; context: Set<number> }
  right: { changed: Set<number>; context: Set<number> }
}

async function getLineScopes(
  sessions: DiffSessionService,
  cache: Map<string, Promise<LineScopes>>,
  sessionId: string,
  entryId: string,
) {
  let value = cache.get(entryId)
  if (!value) {
    value = sessions.openEntryForSearch(sessionId, entryId).then((diff) =>
      parsePatchLineScopes(diff.text?.patchText ?? ''),
    )
    cache.set(entryId, value)
  }
  return value
}

export function parsePatchLineScopes(patch: string): LineScopes {
  const result: LineScopes = {
    left: { changed: new Set(), context: new Set() },
    right: { changed: new Set(), context: new Set() },
  }
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  for (const line of patch.split(/\r?\n/)) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      inHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith('diff --git ')) {
      inHunk = false
    } else if (line.startsWith('+')) {
      result.right.changed.add(newLine++)
    } else if (line.startsWith('-')) {
      result.left.changed.add(oldLine++)
    } else if (line.startsWith(' ')) {
      result.left.context.add(oldLine++)
      result.right.context.add(newLine++)
    }
  }
  return result
}

function lineAllowed(
  scopes: SearchLines,
  side: 'left' | 'right',
  line: number,
  scope: ComparisonSearchQuery['scope'],
) {
  if (scope === 'context') return scopes[side].context.has(line)
  return scopes[side].changed.has(line)
}

function sideMatchesScope(side: 'left' | 'right', scope: ComparisonSearchQuery['scope']) {
  if (scope === 'added') return side === 'right'
  if (scope === 'deleted') return side === 'left'
  return true
}

/** Git ends a line only at LF, so `patchLine` does not count a lone CR. */
export function* iterateLines(contents: string) {
  let lineNumber = 1
  let patchLine = 1
  let start = 0
  let lineFeed = contents.indexOf('\n')
  let carriageReturn = contents.indexOf('\r')
  while (lineFeed >= 0 || carriageReturn >= 0) {
    const endsWithReturn = carriageReturn >= 0 && (lineFeed < 0 || carriageReturn < lineFeed)
    const end = endsWithReturn ? carriageReturn : lineFeed
    yield { lineNumber, patchLine, text: contents.slice(start, end) }
    if (!endsWithReturn || lineFeed === end + 1) patchLine += 1
    start = endsWithReturn && lineFeed === end + 1 ? end + 2 : end + 1
    if (lineFeed >= 0 && lineFeed < start) lineFeed = contents.indexOf('\n', start)
    if (carriageReturn >= 0 && carriageReturn < start) carriageReturn = contents.indexOf('\r', start)
    lineNumber += 1
  }
  yield { lineNumber, patchLine, text: contents.slice(start) }
}

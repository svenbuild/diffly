import { randomUUID } from 'node:crypto'
import {
  readdir,
  stat,
} from 'node:fs/promises'
import { basename, join } from 'node:path'
import type {
  CompareOptions,
  CompareResponse,
  DiffEntry,
  DiffSource,
  DirectoryEntryResult,
  FileDiffResult,
  PollDirectoryCompareResponse,
  StartDirectoryCompareResponse,
  DocumentTarget,
  EditableDocument,
  SaveDocumentRequest,
} from '../../../src/lib/types'
import type {
  DiffSessionProvider,
  DiffSessionRecordLike,
  ProviderEntryData,
  ProviderSessionData,
  SearchTextReader,
} from '../diff/provider'
import {
  buildFileDiff,
  openCompareItem as openLocalCompareItem,
} from '../file-diff'
import { CompareWorkerPool, runDirectoryCompare, type CompareWorkerFactory } from './directory-compare-runner'
import type { CachedDirectoryEntry } from './directory-entry-compare'
import { localEntryCapabilities } from '../diff/capabilities'
import { readLocalDocument, readLocalDocumentText } from '../documents/document-reader'
import { writeLocalDocument } from '../documents/document-writer'
import { fileContentsCache, fileContentsKey } from '../file-contents-cache'

const DIRECTORY_WALK_CONCURRENCY = 16
const DIRECTORY_CACHE_LIMIT = 8
const DIRECTORY_POLL_UPDATE_LIMIT = 10_000
const DIRECTORY_JOB_RETENTION_MS = 60_000
const FINISHED_COMPARE_REUSE_MS = 5_000

interface DirectoryJob {
  cacheKey: string
  entries: DirectoryEntryResult[] | null
  totalCount: number | null
  completedCount: number
  updates: Array<{ index: number; entry: DirectoryEntryResult | null }>
  done: boolean
  error: string | null
  cancelled: boolean
  completedAt: number | null
}

interface DirectoryCacheSession {
  key: string
  entries: Map<string, CachedDirectoryEntry>
}

export class LocalProvider implements DiffSessionProvider {
  private readonly directoryCache = new Map<string, DirectoryCacheSession>()
  private readonly directoryJobs = new Map<string, DirectoryJob>()
  private readonly compareWorkers: CompareWorkerPool | null
  private finishedCompare: { cacheKey: string; entries: DirectoryEntryResult[]; finishedAt: number } | null = null

  /** Without a worker factory, folders are compared on the calling thread. */
  constructor(createCompareWorker: CompareWorkerFactory | null = null) {
    this.compareWorkers = createCompareWorker && new CompareWorkerPool(createCompareWorker)
  }

  create(source: DiffSource, options: CompareOptions): Promise<ProviderSessionData> {
    return this.buildLocalProviderSessionData(source, options, true)
  }

  openEntry(
    session: DiffSessionRecordLike,
    entryId: string,
    options: CompareOptions,
  ): Promise<FileDiffResult> {
    const entry = session.entryData.get(entryId)
    if (!entry) {
      throw new Error('Diff entry was not found.')
    }

    switch (entry.kind) {
      case 'localFile':
        return buildFileDiff(
          entry.leftPath,
          entry.rightPath,
          entry.leftLabel,
          entry.rightLabel,
          options,
        )
      case 'localDirectory':
        return this.openCompareItem(
          entry.leftBase,
          entry.rightBase,
          entry.relativePath,
          options,
        )
      default:
        return throwUnsupportedLocalEntry(entry)
    }
  }

  refresh(session: DiffSessionRecordLike): Promise<ProviderSessionData> {
    return this.buildLocalProviderSessionData(session.source, session.options, false)
  }

  openDocument(
    session: DiffSessionRecordLike,
    target: DocumentTarget,
  ): Promise<EditableDocument> {
    const resolved = resolveLocalDocument(session, target)
    return readLocalDocument({
      path: resolved.path,
      target,
      displayPath: resolved.displayPath,
    }).then((document) => ({
      ...document,
      readOnly: target.kind === 'scratch',
    }))
  }

  createSearchReader(session: DiffSessionRecordLike): SearchTextReader {
    return async (target) =>
      readLocalDocumentText(resolveLocalDocument(session, target).path)
  }

  dispose() {
    fileContentsCache.clear()
  }

  async saveDocument(
    session: DiffSessionRecordLike,
    request: SaveDocumentRequest,
  ): Promise<EditableDocument> {
    if (request.target.kind !== 'local') {
      throw new Error('This local document target is read-only.')
    }
    const resolved = resolveLocalDocument(session, request.target)
    const current = await readLocalDocument({
      path: resolved.path,
      target: request.target,
      displayPath: resolved.displayPath,
    })
    return writeLocalDocument({
      path: resolved.path,
      target: request.target,
      displayPath: resolved.displayPath,
      contents: request.contents,
      expectedRevision: request.expectedRevision,
      originalFormat: current.format,
      format: request.format,
      overwrite: request.overwrite,
    })
  }

  async comparePaths(
    leftPath: string,
    rightPath: string,
    mode: 'file' | 'directory',
    options: CompareOptions,
  ): Promise<CompareResponse> {
    if (mode === 'directory') {
      return {
        kind: 'directory',
        entries: await this.compareDirectories(leftPath, rightPath, options),
      }
    }

    return {
      kind: 'file',
      result: await buildFileDiff(
        leftPath,
        rightPath,
        basename(leftPath),
        basename(rightPath),
        options,
      ),
    }
  }

  async startDirectoryCompare(
    leftPath: string,
    rightPath: string,
    options: CompareOptions,
  ): Promise<StartDirectoryCompareResponse> {
    this.pruneDirectoryJobs()
    const jobId = randomUUID()
    const job: DirectoryJob = {
      cacheKey: directoryCacheKey(leftPath, rightPath, options),
      entries: null,
      totalCount: null,
      completedCount: 0,
      updates: [],
      done: false,
      error: null,
      cancelled: false,
      completedAt: null,
    }
    this.directoryJobs.set(jobId, job)

    void this.runDirectoryJob(job, leftPath, rightPath, options)
    return { jobId }
  }

  pollDirectoryCompare(jobId: string): PollDirectoryCompareResponse {
    this.pruneDirectoryJobs()
    const job = this.directoryJobs.get(jobId)
    if (!job) {
      return {
        totalCount: null,
        completedCount: 0,
        updates: [],
        done: true,
        error: 'Directory compare job was not found.',
      }
    }

    const updates = job.updates.splice(0, DIRECTORY_POLL_UPDATE_LIMIT)
    const done = job.done && job.updates.length === 0
    if (done) {
      this.directoryJobs.delete(jobId)
      if (job.entries) {
        this.finishedCompare = { cacheKey: job.cacheKey, entries: job.entries, finishedAt: Date.now() }
      }
    }

    return {
      totalCount: job.totalCount,
      completedCount: job.completedCount,
      updates,
      done,
      error: job.error,
    }
  }

  cancelDirectoryCompare(jobId: string) {
    const job = this.directoryJobs.get(jobId)
    if (!job) {
      return false
    }

    job.cancelled = true
    job.done = true
    job.updates = []
    job.completedAt = Date.now()
    this.directoryJobs.delete(jobId)
    return true
  }

  openCompareItem(
    leftBase: string,
    rightBase: string,
    relativePath: string,
    options: CompareOptions,
  ): Promise<FileDiffResult> {
    return openLocalCompareItem(leftBase, rightBase, relativePath, options)
  }

  clearDirectoryCompareCache() {
    this.directoryCache.clear()
    this.finishedCompare = null
  }

  // The renderer opens a session right after its compare job has finished.
  // That session gets the entries of the job instead of a second full scan.
  private takeFinishedCompare(cacheKey: string) {
    const finished = this.finishedCompare
    this.finishedCompare = null
    return finished?.cacheKey === cacheKey && Date.now() - finished.finishedAt <= FINISHED_COMPARE_REUSE_MS
      ? finished.entries
      : null
  }

  private async buildLocalProviderSessionData(
    source: DiffSource,
    options: CompareOptions,
    reuseFinishedCompare: boolean,
  ): Promise<ProviderSessionData> {
    if (source.kind !== 'local') {
      throw new Error('Expected a local diff source.')
    }
    if (source.compareMode !== 'file' && source.compareMode !== 'directory') {
      throw new Error('Invalid local compare mode.')
    }

    const entryData = new Map<string, ProviderEntryData>()
    const entries: DiffEntry[] = []

    if (source.compareMode === 'file') {
      const displayPath = basename(source.rightPath) || basename(source.leftPath) || 'File'
      const entry: DiffEntry = {
        id: 'file',
        path: displayPath,
        oldPath: null,
        displayPath,
        status: 'modified',
        leftSize: await getFileSize(source.leftPath),
        rightSize: await getFileSize(source.rightPath),
        capabilities: localEntryCapabilities('modified'),
      }
      entries.push(entry)
      entryData.set(entry.id, {
        kind: 'localFile',
        leftPath: source.leftPath,
        rightPath: source.rightPath,
        leftLabel: basename(source.leftPath),
        rightLabel: basename(source.rightPath),
      })
    } else {
      const finished = reuseFinishedCompare
        ? this.takeFinishedCompare(directoryCacheKey(source.leftPath, source.rightPath, options))
        : null
      const directoryEntries = finished ?? await this.compareDirectories(
        source.leftPath,
        source.rightPath,
        options,
      )
      for (const directoryEntry of directoryEntries) {
        // Unchanged entries are tree-only; diff sessions list real diffs.
        if (directoryEntry.status === 'unchanged') {
          continue
        }
        const entry = mapDirectoryEntryToDiffEntry(directoryEntry)
        entries.push(entry)
        entryData.set(entry.id, {
          kind: 'localDirectory',
          leftBase: source.leftPath,
          rightBase: source.rightPath,
          relativePath: directoryEntry.relativePath,
        })
      }
    }

    return {
      entries,
      entryData,
    }
  }

  private pruneDirectoryJobs() {
    const now = Date.now()
    for (const [jobId, job] of this.directoryJobs) {
      if (job.done && job.completedAt !== null && now - job.completedAt > DIRECTORY_JOB_RETENTION_MS) {
        this.directoryJobs.delete(jobId)
      }
    }
  }

  private getCachedDirectoryEntries(cacheKey: string) {
    const cached = this.directoryCache.get(cacheKey)
    if (!cached) {
      return new Map<string, CachedDirectoryEntry>()
    }

    this.directoryCache.delete(cacheKey)
    this.directoryCache.set(cacheKey, cached)
    return cached.entries
  }

  private setCachedDirectoryEntries(
    cacheKey: string,
    entries: Map<string, CachedDirectoryEntry>,
  ) {
    this.directoryCache.delete(cacheKey)
    this.directoryCache.set(cacheKey, { key: cacheKey, entries })

    while (this.directoryCache.size > DIRECTORY_CACHE_LIMIT) {
      const oldestKey = this.directoryCache.keys().next().value
      if (oldestKey === undefined) {
        return
      }
      this.directoryCache.delete(oldestKey)
    }
  }

  private async runDirectoryJob(
    job: DirectoryJob,
    leftPath: string,
    rightPath: string,
    options: CompareOptions,
  ) {
    try {
      if (job.cancelled) {
        return
      }

      const entries = await this.compareDirectories(leftPath, rightPath, options, (index, entry) => {
        if (job.cancelled) {
          return
        }
        job.completedCount += 1
        if (entry) {
          job.updates.push({ index, entry })
        }
      }, (total) => {
        job.totalCount = total
      }, () => job.cancelled)

      if (job.cancelled) {
        return
      }

      if (job.totalCount === null) {
        job.totalCount = entries.length
        entries.forEach((entry, index) => {
          job.completedCount += 1
          job.updates.push({ index, entry })
        })
      }
      job.entries = entries
    } catch (error) {
      if (!job.cancelled) {
        job.error = errorMessage(error)
      }
    } finally {
      job.done = true
      job.completedAt = Date.now()
    }
  }

  private async compareDirectories(
    leftPath: string,
    rightPath: string,
    options: CompareOptions,
    onUpdate?: (index: number, entry: DirectoryEntryResult | null) => void,
    onTotal?: (total: number) => void,
    isCancelled?: () => boolean,
  ): Promise<DirectoryEntryResult[]> {
    const [leftInfo, rightInfo] = await Promise.all([stat(leftPath), stat(rightPath)])
    if (!leftInfo.isDirectory()) {
      throw new Error('The left path is not a directory.')
    }
    if (!rightInfo.isDirectory()) {
      throw new Error('The right path is not a directory.')
    }

    const [leftFiles, rightFiles] = await Promise.all([
      collectDirectoryFiles(leftPath, isCancelled),
      collectDirectoryFiles(rightPath, isCancelled),
    ])

    if (isCancelled?.()) {
      return []
    }

    const allPaths = Array.from(new Set([...leftFiles.keys(), ...rightFiles.keys()])).sort()
    const cacheKey = directoryCacheKey(leftPath, rightPath, options)
    const previousEntries = this.getCachedDirectoryEntries(cacheKey)
    const nextEntries = new Map<string, CachedDirectoryEntry>()
    const resultSlots: Array<DirectoryEntryResult | null> = new Array(allPaths.length).fill(null)
    onTotal?.(allPaths.length)

    await runDirectoryCompare({
      tasks: allPaths.map((relativePath) => ({
        relativePath,
        leftPath: leftFiles.get(relativePath) ?? null,
        rightPath: rightFiles.get(relativePath) ?? null,
        cached: previousEntries.get(relativePath),
      })),
      options,
      onEntry(index, entry) {
        nextEntries.set(allPaths[index]!, entry)
        resultSlots[index] = entry.result
        onUpdate?.(index, entry.result)
      },
      contentsStore: {
        hasRoomFor: (byteLength) => fileContentsCache.hasRoomFor(byteLength),
        keep: ({ path, identity, bytes }) => fileContentsCache.set(fileContentsKey(path), identity, bytes),
      },
      isCancelled: isCancelled ?? (() => false),
    }, this.compareWorkers)

    if (isCancelled?.()) {
      return []
    }
    // When a whole side is gone, e.g. a network drive, its files are not deleted.
    await Promise.all([stat(leftPath), stat(rightPath)])

    const results = resultSlots.filter((entry): entry is DirectoryEntryResult => entry !== null)
    this.setCachedDirectoryEntries(cacheKey, nextEntries)
    return results
  }
}

function directoryCacheKey(leftPath: string, rightPath: string, options: CompareOptions) {
  return JSON.stringify({ leftPath, rightPath, ...options })
}

async function getFileSize(pathValue: string): Promise<number | null> {
  try {
    return (await stat(pathValue)).size
  } catch {
    return null
  }
}

async function collectDirectoryFiles(root: string, isCancelled?: () => boolean) {
  const files = new Map<string, string>()
  const pending: Array<{ absolutePath: string; relativePath: string }> = [
    { absolutePath: root, relativePath: '' },
  ]
  let pendingHead = 0
  let activeCount = 0
  let done = false

  return new Promise<Map<string, string>>((resolveFiles, rejectFiles) => {
    const pump = () => {
      if (isCancelled?.()) {
        done = true
        resolveFiles(files)
        return
      }

      while (!done && activeCount < DIRECTORY_WALK_CONCURRENCY && pendingHead < pending.length) {
        const current = pending[pendingHead]
        pendingHead += 1
        if (!current) {
          continue
        }

        activeCount += 1
        void readdir(current.absolutePath, { withFileTypes: true })
          .then((entries) => {
            if (isCancelled?.()) {
              return
            }

            for (const entry of entries) {
              if (isCancelled?.()) {
                return
              }

              const absolutePath = join(current.absolutePath, entry.name)
              const relativePath = current.relativePath
                ? `${current.relativePath}/${entry.name}`
                : entry.name

              if (entry.isDirectory()) {
                pending.push({ absolutePath, relativePath })
              } else if (entry.isFile()) {
                files.set(relativePath, absolutePath)
              }
            }
          })
          .catch((error) => {
            done = true
            rejectFiles(error)
          })
          .finally(() => {
            activeCount -= 1
            if (done) {
              return
            }

            if (activeCount === 0 && pendingHead >= pending.length) {
              done = true
              resolveFiles(files)
              return
            }

            pump()
          })
      }
    }

    pump()
  })
}

function mapDirectoryEntryToDiffEntry(entry: DirectoryEntryResult): DiffEntry {
  const status = mapDirectoryEntryStatus(entry.status)
  return {
    id: encodeURIComponent(entry.relativePath),
    path: entry.relativePath,
    oldPath: null,
    displayPath: entry.relativePath,
    status,
    leftSize: entry.leftSize,
    rightSize: entry.rightSize,
    binary: entry.status === 'unsupported' ? true : undefined,
    capabilities: localEntryCapabilities(status, entry.status === 'unsupported'),
  }
}

function mapDirectoryEntryStatus(status: DirectoryEntryResult['status']): DiffEntry['status'] {
  switch (status) {
    case 'modified':
      return 'modified'
    case 'leftOnly':
      return 'deleted'
    case 'rightOnly':
      return 'added'
    case 'unsupported':
    // 'unchanged' is filtered out before mapping; treat defensively as
    // unsupported so the mapping stays total.
    case 'unchanged':
      return 'unsupported'
  }
}

function resolveLocalDocument(
  session: DiffSessionRecordLike,
  target: DocumentTarget,
): { path: string; displayPath: string } {
  const entryId = target.kind === 'scratch' ? target.sourceEntryId : target.entryId
  const side = target.kind === 'scratch' ? target.sourceSide : target.kind === 'local' ? target.side : null
  if (side === null) {
    throw new Error('Invalid local document target.')
  }
  const entry = session.entryData.get(entryId)
  if (!entry) {
    throw new Error('Diff entry was not found.')
  }

  if (entry.kind === 'localFile') {
    return {
      path: side === 'left' ? entry.leftPath : entry.rightPath,
      displayPath: side === 'left' ? entry.leftLabel : entry.rightLabel,
    }
  }
  if (entry.kind === 'localDirectory') {
    return {
      path: join(side === 'left' ? entry.leftBase : entry.rightBase, entry.relativePath),
      displayPath: entry.relativePath,
    }
  }
  throw new Error('Unsupported local document target.')
}

function throwUnsupportedLocalEntry(entry: ProviderEntryData): Promise<FileDiffResult> {
  void entry
  throw new Error('Unsupported local diff entry data.')
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

import type {
  EditableDocument,
  MutationError,
  MutationResult,
  SaveDocumentRequest,
  SaveDocumentResult,
  SaveDocumentsRequest,
} from '../../../src/lib/workspace-types'
import { documentTargetSessionId, type DiffSessionService } from '../diff/diff-session-service'
import { UnsupportedDocumentEncodingError } from './document-reader'
import { isSameFile, revisionsEqual, sha256 } from './document-revision'
import { encodeForSaving, StaleDocumentError } from './document-writer'
import type { DocumentWatchService } from './document-watch-service'

export class DocumentService {
  private mutationQueue: Promise<unknown> = Promise.resolve()
  private readonly diffSessions: DiffSessionService
  private readonly watchers: DocumentWatchService | null

  constructor(diffSessions: DiffSessionService, watchers: DocumentWatchService | null = null) {
    this.diffSessions = diffSessions
    this.watchers = watchers
  }

  watch(id: string, target: SaveDocumentRequest['target'], onChange: (change: {
    target: SaveDocumentRequest['target']
    revision: EditableDocument['revision'] | null
  }) => void) {
    const path = this.diffSessions.resolveWatchPath(target)
    if (!path || !this.watchers) return false
    this.watchers.watch(id, documentTargetSessionId(target), path, () => {
      // open can throw at once instead of rejecting.
      void Promise.resolve().then(() => this.open(target))
        .then((document) => onChange({ target, revision: document.revision }))
        .catch(() => onChange({ target, revision: null }))
    })
    return true
  }

  unwatch(id: string) {
    this.watchers?.unwatch(id)
  }

  /** Ends the watches first: a watched file that changes later has no session to open it. */
  disposeSession(sessionId: string) {
    this.watchers?.unwatchSession(sessionId)
    this.diffSessions.dispose(sessionId)
  }

  open(target: Parameters<DiffSessionService['openDocument']>[0]) {
    return this.diffSessions.openDocument(target)
  }

  save(request: SaveDocumentRequest): Promise<MutationResult<SaveDocumentResult>> {
    return this.enqueueMutation(async () => {
      try {
        const document = await this.diffSessions.saveDocument(request)
        return { ok: true, value: { document } }
      } catch (error) {
        return { ok: false, error: toMutationError(error) }
      }
    })
  }

  saveAll(request: SaveDocumentsRequest): Promise<MutationResult<EditableDocument[]>> {
    return this.enqueueMutation(async () => {
      const originals: EditableDocument[] = []
      const saved: EditableDocument[] = []
      try {
        for (const item of request.documents) {
          const original = await this.diffSessions.openDocument(item.target)
          const isUnchanged = item.target.kind === 'gitIndex' ? revisionsEqual : isSameFile
          if (!item.overwrite && !isUnchanged(original.revision, item.expectedRevision)) {
            throw new StaleDocumentError(original.revision)
          }
          originals.push(original)
        }

        for (const item of request.documents) {
          saved.push(await this.diffSessions.saveDocument(item))
        }
        return { ok: true, value: saved }
      } catch (error) {
        const stillChanged = await this.rollbackSavedDocuments(originals, saved, request.documents)
        if (stillChanged.length > 0) {
          throw new Error(
            `Save failed: ${error instanceof Error ? error.message : String(error)} These files were already saved and could not be put back: ${stillChanged.join(', ')}`,
            { cause: error },
          )
        }
        return { ok: false, error: toMutationError(error) }
      }
    })
  }

  /** Returns the files that could not be put back, also because another program changed them since. */
  private async rollbackSavedDocuments(
    originals: EditableDocument[],
    saved: EditableDocument[],
    requests: SaveDocumentRequest[],
  ) {
    const stillChanged: string[] = []
    for (let index = saved.length - 1; index >= 0; index -= 1) {
      const original = originals[index]
      const current = saved[index]
      if (!original || !current || original.target.kind === 'scratch') continue
      // Another program can write between the save and the read that follows it.
      const { contents, format } = requests[index]!
      const written = encodeForSaving(original, format, contents).bytes
      if (current.revision.sha256 !== sha256(written)) {
        stillChanged.push(original.displayPath)
        continue
      }
      try {
        await this.diffSessions.saveDocument({
          target: original.target,
          contents: original.contents,
          expectedRevision: current.revision,
          format: original.format,
        })
      } catch {
        stillChanged.push(original.displayPath)
      }
    }
    return stillChanged
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation)
    this.mutationQueue = result.catch(() => undefined)
    return result
  }
}

function toMutationError(error: unknown): MutationError {
  if (error instanceof StaleDocumentError) {
    return { code: 'STALE_DOCUMENT', currentRevision: error.currentRevision }
  }
  if (error instanceof UnsupportedDocumentEncodingError) {
    return { code: 'UNSUPPORTED_ENCODING' }
  }
  if (error instanceof Error) {
    if (/read.?only|scratch/i.test(error.message)) return { code: 'READ_ONLY_SOURCE' }
    if (/outside/i.test(error.message)) return { code: 'PATH_OUTSIDE_SESSION' }
  }
  throw error
}

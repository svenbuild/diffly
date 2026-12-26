import type { WorkspaceDocumentState } from './document-store'
import type { DraftSummary, SaveDraftRequest } from '../workspace-types'

interface DraftApi {
  saveDraft(draft: SaveDraftRequest): Promise<DraftSummary>
  deleteDraft(id: string): Promise<void>
}

export class DraftController {
  /** Per document: the next write, and when its first letter without a draft was typed. */
  private readonly timers = new Map<string, { timer: number; since: number }>()
  /** Per document: the id of its draft on disk, once the last write has ended. */
  private readonly stored = new Map<string, Promise<string | null>>()
  /** Never reject, and leave the set when they end. */
  readonly deletions = new Set<Promise<void>>()
  private readonly api: DraftApi
  private readonly delayMs: number
  private readonly maxDelayMs: number

  constructor(api: DraftApi, delayMs = 750, maxDelayMs = 3000) {
    this.api = api
    this.delayMs = delayMs
    this.maxDelayMs = maxDelayMs
  }

  schedule(state: WorkspaceDocumentState) {
    if (!state.dirty) {
      this.discard(state.id)
      return
    }
    const now = performance.now()
    const since = this.timers.get(state.id)?.since ?? now
    this.cancel(state.id)
    const timer = window.setTimeout(() => {
      this.timers.delete(state.id)
      void this.persist(state)
    }, Math.min(this.delayMs, since + this.maxDelayMs - now))
    this.timers.set(state.id, { timer, since })
  }

  persist(state: WorkspaceDocumentState) {
    const previous = this.stored.get(state.id) ?? null
    const writing = this.api.saveDraft({
      target: state.document.target,
      contents: state.contents,
      originalRevision: state.outdatedRevision ?? state.document.revision,
      format: {
        ...state.format,
        hasTrailingNewline: /(?:\r\n|\r|\n)$/.test(state.contents),
      },
      selections: state.selections,
      scrollTop: state.scrollTop,
    })
    this.stored.set(state.id, writing.then((draft) => draft.id, () => previous))
    return writing
  }

  cancel(id: string) {
    window.clearTimeout(this.timers.get(id)?.timer)
    this.timers.delete(id)
  }

  /** Also deletes the draft on disk. Only for text that is saved or given up. */
  discard(id: string) {
    this.cancel(id)
    const stored = this.stored.get(id)
    if (!stored) return
    this.stored.delete(id)
    const deletion = stored.then((draftId) => {
      // A newer draft of the same document has replaced the file meanwhile.
      if (draftId === null || this.stored.has(id)) return
      return this.api.deleteDraft(draftId)
    }).catch(() => undefined).finally(() => this.deletions.delete(deletion))
    this.deletions.add(deletion)
  }

  dispose() {
    for (const id of this.timers.keys()) this.cancel(id)
  }
}

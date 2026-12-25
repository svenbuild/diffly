import { listReviewHunks, openEditableDocument } from '../api'
import type { DocumentTarget } from '../workspace-types'
import type { PartialChangeOperation } from '../review-types'
import { hunkResolution } from './hunk-resolution-store'

export class HunkController {
  private loadRevision = 0

  async load(sessionId: string, entryId: string) {
    const revision = ++this.loadRevision
    hunkResolution.update((state) => ({ ...state, loadingEntryId: entryId, error: null }))
    try {
      const hunks = await listReviewHunks(sessionId, entryId)
      if (revision !== this.loadRevision) return hunks
      hunkResolution.update((state) => {
        const hunksByEntry = new Map(state.hunksByEntry)
        hunksByEntry.set(entryId, hunks)
        return { ...state, hunksByEntry, loadingEntryId: null }
      })
      return hunks
    } catch (error) {
      if (revision !== this.loadRevision) return []
      hunkResolution.update((state) => ({
        ...state,
        loadingEntryId: null,
        error: error instanceof Error ? error.message : String(error),
      }))
      return []
    }
  }
}

export async function loadRevisions(
  sessionId: string,
  entryId: string,
  operation: PartialChangeOperation,
) {
  if (operation.startsWith('apply')) {
    const [left, right] = await Promise.all([
      openEditableDocument({ kind: 'local', sessionId, entryId, side: 'left' }),
      openEditableDocument({ kind: 'local', sessionId, entryId, side: 'right' }),
    ])
    return { leftRevision: left.revision, rightRevision: right.revision }
  }
  const target: DocumentTarget = operation === 'unstage'
    ? { kind: 'gitIndex', sessionId, entryId }
    : { kind: 'gitWorktree', sessionId, entryId }
  const document = await openEditableDocument(target)
  return { leftRevision: null, rightRevision: document.revision }
}

export const workspaceHunkController = new HunkController()

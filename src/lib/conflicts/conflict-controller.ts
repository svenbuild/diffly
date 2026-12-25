import { get } from 'svelte/store'
import { openConflict, resolveConflict, saveDocumentDraft, undoConflictResolution } from '../api'
import type { ConflictDocument } from '../conflict-types'
import { conflictStore, emptyConflictState } from './conflict-store'

export const STARTED_RESOLUTION_MESSAGE =
  'The conflict has a started resolution. Finish it or press Reset first.'

export class ConflictController {
  private openGeneration = 0

  /** Returns null when another conflict was opened, or this one closed, in the meantime. */
  async open(sessionId: string, entryId: string) {
    const generation = ++this.openGeneration
    conflictStore.set({ ...emptyConflictState, loading: true })
    try {
      const document = await openConflict(sessionId, entryId)
      if (generation !== this.openGeneration) return null
      conflictStore.set({ ...emptyConflictState, document, draft: initialDraft(document) })
      return document
    } catch (error) {
      if (generation !== this.openGeneration) return null
      conflictStore.update((state) => ({ ...state, loading: false, error: message(error) }))
      throw error
    }
  }

  close() {
    this.openGeneration += 1
    conflictStore.set(emptyConflictState)
  }

  hasStartedResolution() {
    const { document, draft, resolved } = get(conflictStore)
    return document !== null && !resolved && draft !== initialDraft(document)
  }

  updateDraft(contents: string) {
    conflictStore.update((state) => ({ ...state, draft: contents, error: null }))
  }

  replaceDraft(contents: string) {
    conflictStore.update((state) => ({
      ...state,
      draft: contents,
      renderRevision: state.renderRevision + 1,
      error: null,
    }))
  }

  resetDraft() {
    conflictStore.update((state) => ({
      ...state,
      draft: state.document ? initialDraft(state.document) : '',
      renderRevision: state.renderRevision + 1,
      error: null,
    }))
  }

  async saveDraft() {
    const state = get(conflictStore)
    const working = state.document?.workingFile
    if (!working) throw new Error('This conflict has no working file draft.')
    return saveDocumentDraft({
      target: working.target,
      contents: state.draft,
      originalRevision: working.revision,
      format: working.format,
      selections: [],
      scrollTop: 0,
    })
  }

  async resolve(sessionId: string, entryId: string, resolution?: 'current' | 'incoming' | 'delete') {
    const state = get(conflictStore)
    if (!state.document) throw new Error('Conflict is not loaded.')
    conflictStore.update((value) => ({ ...value, resolving: true, error: null }))
    try {
      const result = await resolveConflict({
        sessionId,
        entryId,
        expectedRevision: state.document.revision,
        resolution: resolution === 'delete'
          ? { kind: 'delete' }
          : resolution
            ? { kind: 'side', side: resolution }
            : { kind: 'contents', contents: state.draft },
      })
      // Another conflict may have been opened meanwhile.
      conflictStore.update((value) => value.document === state.document
        ? { ...value, resolving: false, resolved: true }
        : value)
      return result
    } catch (error) {
      conflictStore.update((value) => value.document === state.document
        ? { ...value, resolving: false, error: message(error) }
        : value)
      throw error
    }
  }

  undo(sessionId: string) {
    return undoConflictResolution(sessionId)
  }
}

function initialDraft(document: ConflictDocument) {
  return document.markerContents ?? document.workingFile?.contents ??
    document.current?.contents ?? document.incoming?.contents ?? ''
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export const workspaceConflictController = new ConflictController()

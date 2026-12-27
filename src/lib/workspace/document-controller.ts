import { get } from 'svelte/store'
import {
  deleteDocumentDraft,
  listDocumentDrafts,
  loadDocumentDraft,
  openEditableDocument,
  saveDocumentDraft,
  saveEditableDocument,
  saveEditableDocumentAs,
  saveEditableDocuments,
  watchEditableDocument,
  unwatchEditableDocument,
  onEditableDocumentExternalChange,
} from '../api'
import type {
  DocumentDraft,
  DocumentTarget,
  DocumentFormat,
  EditableDocument,
  MutationResult,
  SaveDocumentResult,
} from '../workspace-types'
import {
  documentWorkspace,
  workspaceDocumentId,
  type WorkspaceDocumentState,
} from './document-store'
import { DraftController } from './draft-controller'

interface DocumentApi {
  open(target: DocumentTarget): Promise<EditableDocument>
  save(request: Parameters<typeof saveEditableDocument>[0]): ReturnType<typeof saveEditableDocument>
  saveAll(request: Parameters<typeof saveEditableDocuments>[0]): ReturnType<typeof saveEditableDocuments>
  saveAs: typeof saveEditableDocumentAs
  listDrafts: typeof listDocumentDrafts
  saveDraft: typeof saveDocumentDraft
  deleteDraft: typeof deleteDocumentDraft
  loadDraft: typeof loadDocumentDraft
  watch?: typeof watchEditableDocument
  unwatch?: typeof unwatchEditableDocument
  onExternalChange?: typeof onEditableDocumentExternalChange
}

const defaultApi: DocumentApi = {
  open: openEditableDocument,
  save: saveEditableDocument,
  saveAll: saveEditableDocuments,
  saveAs: saveEditableDocumentAs,
  listDrafts: listDocumentDrafts,
  saveDraft: saveDocumentDraft,
  deleteDraft: deleteDocumentDraft,
  loadDraft: loadDocumentDraft,
  watch: watchEditableDocument,
  unwatch: unwatchEditableDocument,
  onExternalChange: onEditableDocumentExternalChange,
}

export class DocumentController {
  private openGeneration = 0
  /** One for all documents, so that the newest search hit has the highest number. */
  private focusRevision = 0
  private recoverySessionId = ''
  private readonly saves = new Set<Promise<void>>()
  private readonly externalReads = new Map<string, number>()
  private readonly api: DocumentApi
  private readonly drafts: DraftController
  private unsubscribeExternal: (() => void) | null = null

  constructor(api: DocumentApi = defaultApi) {
    this.api = api
    this.drafts = new DraftController(api)
  }

  async open(target: DocumentTarget) {
    const generation = ++this.openGeneration
    const id = workspaceDocumentId(target)
    const existing = get(documentWorkspace).documents.get(id)
    if (existing) {
      documentWorkspace.update((state) => ({ ...state, activeDocumentId: id, mode: 'edit', loading: false }))
      return existing
    }

    documentWorkspace.update((state) => ({ ...state, loading: true }))
    try {
      const document = await this.api.open(target)
      // Opened twice, the user can have typed into the first one already.
      const item = get(documentWorkspace).documents.get(id) ?? workspaceStateFromDocument(document)
      documentWorkspace.update((state) => {
        const documents = new Map(state.documents)
        documents.set(id, item)
        return generation === this.openGeneration
          ? { ...state, documents, activeDocumentId: id, loading: false, mode: 'edit' }
          : { ...state, documents }
      })
      await this.api.watch?.(target).catch(() => false)
      this.ensureExternalSubscription()
      return item
    } catch (error) {
      if (generation === this.openGeneration) documentWorkspace.update((state) => ({ ...state, loading: false }))
      throw error
    }
  }

  cancelPendingOpen() {
    this.openGeneration += 1
    documentWorkspace.update(state => ({ ...state, loading: false }))
  }

  updateContents(id: string, contents: string, editorState?: {
    selections?: DocumentDraft['selections']
    scrollTop?: number
  }) {
    let updated: WorkspaceDocumentState | null = null
    documentWorkspace.update((state) => {
      const current = state.documents.get(id)
      if (!current) return state
      // The writer follows the format, so it must know about an added or removed last line break.
      const format = { ...current.format, hasTrailingNewline: /[\r\n]$/.test(contents) }
      updated = {
        ...current,
        contents,
        format,
        dirty: contents !== current.document.contents || !formatsEqual(format, current.document.format),
        error: null,
        selections: editorState?.selections ?? current.selections,
        scrollTop: editorState?.scrollTop ?? current.scrollTop,
        // The editor must draw text that it did not type itself.
        renderRevision: current.renderRevision + (editorState ? 0 : 1),
      }
      const documents = new Map(state.documents)
      documents.set(id, updated)
      return { ...state, documents }
    })
    if (updated) this.drafts.schedule(updated)
  }

  save(id: string) {
    return this.trackSave(this.runSave(id))
  }

  saveAll() {
    return this.trackSave(this.runSaveAll())
  }

  saveAs(id: string) {
    return this.trackSave(this.runSaveAs(id))
  }

  private trackSave<T>(save: Promise<T>) {
    const ended: Promise<void> = save.then(() => undefined, () => undefined).finally(() => this.saves.delete(ended))
    this.saves.add(ended)
    return save
  }

  private async runSave(id: string) {
    const current = get(documentWorkspace).documents.get(id)
    if (!current || !current.dirty) return null
    this.patch(id, { saving: true, error: null })
    let result: MutationResult<SaveDocumentResult>
    try {
      result = await this.api.save({
        target: current.document.target,
        contents: current.contents,
        // Of a restored draft, the version it was typed in. Lines that another program has added since then must not get lost.
        expectedRevision: current.outdatedRevision ?? current.document.revision,
        format: current.format,
      })
    } catch (error) {
      this.patch(id, { saving: false, error: message(error) })
      throw error
    }
    if (!result.ok) {
      this.patch(id, { saving: false, error: result.error.code })
      return result
    }
    this.replaceSaved(id, result.value.document, current)
    return result
  }

  private async runSaveAll() {
    const dirty = Array.from(get(documentWorkspace).documents.values()).filter((item) => item.dirty)
    if (dirty.length === 0) return null
    for (const item of dirty) this.patch(item.id, { saving: true, error: null })
    const writable = dirty.filter((item) => !item.document.readOnly && item.document.target.kind !== 'scratch')
    const copies = dirty.filter((item) => !writable.includes(item))
    let result: MutationResult<EditableDocument[]>
    try {
      result = writable.length > 0 ? await this.api.saveAll({
        documents: writable.map((item) => ({
          target: item.document.target,
          contents: item.contents,
          expectedRevision: item.outdatedRevision ?? item.document.revision,
          format: item.format,
        })),
      }) : { ok: true, value: [] }
    } catch (error) {
      for (const item of dirty) this.patch(item.id, { saving: false, error: message(error) })
      throw error
    }
    if (!result.ok) {
      for (const item of dirty) this.patch(item.id, { saving: false, error: result.error.code })
      return result
    }
    result.value.forEach((document, index) => {
      const item = writable[index]
      if (item) this.replaceSaved(item.id, document, item)
    })
    try {
      for (const item of copies) {
        const exported = await this.saveAs(item.id)
        if (exported?.canceled) return { ok: false as const, canceled: true, error: { code: 'READ_ONLY_SOURCE' as const } }
      }
    } finally {
      for (const item of copies) this.patch(item.id, { saving: false })
    }
    return result
  }

  private async runSaveAs(id: string) {
    const current = get(documentWorkspace).documents.get(id)
    if (!current) return null
    this.patch(id, { saving: true, error: null })
    try {
      const result = await this.api.saveAs({
        target: current.document.target,
        contents: current.contents,
        format: current.format,
        suggestedName: current.document.name,
      })
      if (!result.canceled) {
        documentWorkspace.update((state) => {
          const item = state.documents.get(id)
          if (!item) return state
          const documents = new Map(state.documents)
          documents.set(id, {
            ...item,
            document: { ...item.document, contents: current.contents, format: current.format },
            dirty: item.contents !== current.contents || !formatsEqual(item.format, current.format),
            saving: false,
          })
          return { ...state, documents }
        })
        this.updateDraft(id)
      } else {
        this.patch(id, { saving: false })
      }
      return result
    } catch (error) {
      this.patch(id, { saving: false, error: message(error) })
      throw error
    }
  }

  async loadRecoveryIndex(sessionId: string) {
    this.recoverySessionId = sessionId
    documentWorkspace.update((state) => ({ ...state, recoveredDrafts: [] }))
    const recoveredDrafts = await this.api.listDrafts(sessionId)
    if (this.recoverySessionId !== sessionId) return []
    documentWorkspace.update((state) => ({ ...state, recoveredDrafts }))
    return recoveredDrafts
  }

  /** Returns null when the text was not opened here. Its draft is kept then. */
  async restoreDraft(id: string, sessionId: string, isOpen = () => true) {
    if (get(documentWorkspace).recoveredDrafts.find((draft) => draft.id === id)?.place === 'elsewhere') return null
    const draft = await this.api.loadDraft(id)
    if (!draft) return null
    const target = remapDraftTarget(draft.target, sessionId)
    let document: EditableDocument
    let externalDocument: EditableDocument | null = null
    try {
      document = await this.api.open(target)
      if (!revisionsEqual(document.revision, draft.originalRevision)) externalDocument = document
    } catch {
      document = {
        target,
        name: draftEntryName(target),
        displayPath: draftEntryName(target),
        contents: '',
        revision: draft.originalRevision,
        format: draft.format,
        readOnly: true,
        cacheKey: `recovered:${draft.id}:${draft.originalRevision.sha256}`,
      }
    }
    // A new draft of a comparison that was left meanwhile would not know where it belongs.
    if (!isOpen()) return null
    // Another draft of the same file is open already.
    if (get(documentWorkspace).documents.get(workspaceDocumentId(target))?.dirty) return null
    const item: WorkspaceDocumentState = {
      id: workspaceDocumentId(target),
      document,
      format: draft.format,
      contents: draft.contents,
      dirty: draft.contents !== document.contents || !formatsEqual(draft.format, document.format),
      saving: false,
      externalChanged: externalDocument !== null,
      outdatedRevision: externalDocument && draft.originalRevision,
      externalDocument,
      error: null,
      selections: draft.selections,
      scrollTop: draft.scrollTop,
      focusRevision: 0,
      renderRevision: 0,
    }
    documentWorkspace.update((state) => {
      const documents = new Map(state.documents)
      documents.set(item.id, item)
      return {
        ...state,
        documents,
        activeDocumentId: item.id,
        mode: 'edit',
        recoveredDrafts: state.recoveredDrafts.filter((summary) => summary.id !== id),
      }
    })
    // The new draft is written first, or a crash right now would lose the text.
    const stored = item.dirty ? await this.drafts.persist(item).then((draft) => draft.id, () => null) : ''
    if (stored === null) this.drafts.schedule(item)
    else if (stored !== id) await this.api.deleteDraft(id)
    await this.api.watch?.(target).catch(() => false)
    this.ensureExternalSubscription()
    return item
  }

  async discardRecoveredDrafts(ids: string[]) {
    await Promise.all(ids.map((id) => this.api.deleteDraft(id)))
    documentWorkspace.update((state) => ({
      ...state,
      recoveredDrafts: state.recoveredDrafts.filter((draft) => !ids.includes(draft.id)),
    }))
  }

  async saveRecoveredDraftCopies(ids: string[]) {
    for (const id of ids) {
      const draft = await this.api.loadDraft(id)
      if (!draft) continue
      const path = get(documentWorkspace).recoveredDrafts.find((item) => item.id === id)?.path ?? draftEntryName(draft.target)
      const result = await this.api.saveAs({
        target: draft.target,
        contents: draft.contents,
        format: draft.format,
        suggestedName: path.split(/[\\/]/).pop() || draftEntryName(draft.target),
      })
      if (result.canceled) return false
      await this.discardRecoveredDrafts([id])
    }
    return true
  }

  async handleExternalChange(target: DocumentTarget): Promise<void> {
    const id = workspaceDocumentId(target)
    const current = get(documentWorkspace).documents.get(id)
    if (!current) return
    const read = (this.externalReads.get(id) ?? 0) + 1
    this.externalReads.set(id, read)
    const externalDocument = await this.api.open(target).catch(() => null)
    const latest = get(documentWorkspace).documents.get(id)
    if (!latest || this.externalReads.get(id) !== read) return
    // A save ended during the read, so the read may hold the text from before it.
    if (latest.document !== current.document) return this.handleExternalChange(target)
    if (externalDocument && revisionsEqual(externalDocument.revision, latest.document.revision)) {
      if (latest.externalChanged) {
        this.patch(id, latest.outdatedRevision ? { externalDocument } : { externalChanged: false, externalDocument: null })
      }
      return
    }
    if (externalDocument && !latest.dirty && !latest.saving) this.replaceExternal(id, externalDocument)
    else this.patch(id, { externalChanged: true, externalDocument })
  }

  async reloadExternal(id: string) {
    const current = get(documentWorkspace).documents.get(id)
    if (!current) return
    const document = current.externalDocument ?? await this.api.open(current.document.target)
    const latest = get(documentWorkspace).documents.get(id)
    // Text typed or saved during the read was not part of the user's confirmation.
    if (latest?.contents !== current.contents || latest.document !== current.document) return
    this.drafts.discard(id)
    this.replaceExternal(id, latest.externalDocument ?? document)
  }

  focusMatch(target: DocumentTarget, lineNumber: number, startColumn: number, endColumn: number) {
    const id = workspaceDocumentId(target)
    documentWorkspace.update((state) => {
      const current = state.documents.get(id)
      if (!current) return state
      const documents = new Map(state.documents)
      documents.set(id, {
        ...current,
        selections: [{
          start: { line: Math.max(0, lineNumber - 1), character: startColumn },
          end: { line: Math.max(0, lineNumber - 1), character: endColumn },
          direction: 1,
        }],
        focusRevision: this.focusRevision += 1,
      })
      return { ...state, documents, activeDocumentId: id, mode: 'edit' }
    })
  }

  close(id: string, discard = false) {
    const current = get(documentWorkspace).documents.get(id)
    if (!current || (current.dirty && !discard)) return false
    this.drafts.discard(id)
    void this.api.unwatch?.(current.document.target).catch(() => undefined)
    documentWorkspace.update((state) => {
      const documents = new Map(state.documents)
      documents.delete(id)
      return {
        ...state,
        documents,
        activeDocumentId: state.activeDocumentId === id
          ? documents.keys().next().value ?? null
          : state.activeDocumentId,
      }
    })
    return true
  }

  /** Waits for running saves, and until the drafts of saved and discarded documents are gone from the disk. */
  async settled() {
    while (this.saves.size > 0 || this.drafts.deletions.size > 0) {
      await Promise.all([...this.saves, ...this.drafts.deletions])
    }
  }

  dispose() {
    this.cancelPendingOpen()
    this.drafts.dispose()
    this.unsubscribeExternal?.()
    this.unsubscribeExternal = null
    for (const item of get(documentWorkspace).documents.values()) {
      void this.api.unwatch?.(item.document.target).catch(() => undefined)
    }
  }

  private replaceSaved(id: string, document: EditableDocument, submitted?: WorkspaceDocumentState) {
    const reported = get(documentWorkspace).documents.get(id)?.externalChanged
    documentWorkspace.update((state) => {
      const current = state.documents.get(id)
      if (!current) return state
      const editedDuringSave = submitted && (current.contents !== submitted.contents || !formatsEqual(current.format, submitted.format))
      const documents = new Map(state.documents)
      documents.set(id, {
        ...current,
        document,
        format: editedDuringSave
          ? { ...document.format, hasTrailingNewline: current.format.hasTrailingNewline }
          : document.format,
        contents: editedDuringSave ? current.contents : document.contents,
        dirty: Boolean(editedDuringSave),
        saving: false,
        externalChanged: false,
        externalDocument: null,
        outdatedRevision: null,
        error: null,
      })
      return { ...state, documents }
    })
    this.updateDraft(id)
    // Reported during the save: either the save itself or a change that came right after it.
    if (reported) void this.handleExternalChange(document.target)
  }

  /** Deletes the draft of a saved document, or stores the text typed during the save. */
  private updateDraft(id: string) {
    const current = get(documentWorkspace).documents.get(id)
    if (current) this.drafts.schedule(current)
    else this.drafts.discard(id)
  }

  private patch(id: string, patch: Partial<WorkspaceDocumentState>) {
    documentWorkspace.update((state) => {
      const current = state.documents.get(id)
      if (!current) return state
      const documents = new Map(state.documents)
      documents.set(id, { ...current, ...patch })
      return { ...state, documents }
    })
  }

  private replaceExternal(id: string, document: EditableDocument) {
    documentWorkspace.update((state) => {
      const current = state.documents.get(id)
      if (!current) return state
      const documents = new Map(state.documents)
      documents.set(id, {
        ...current,
        document,
        contents: document.contents,
        format: document.format,
        dirty: false,
        externalChanged: false,
        externalDocument: null,
        outdatedRevision: null,
        renderRevision: current.renderRevision + 1,
      })
      return { ...state, documents }
    })
  }

  private ensureExternalSubscription() {
    if (this.unsubscribeExternal || !this.api.onExternalChange) return
    this.unsubscribeExternal = this.api.onExternalChange((change) => {
      void this.handleExternalChange(change.target)
    })
  }
}

function workspaceStateFromDocument(document: EditableDocument): WorkspaceDocumentState {
  return {
    id: workspaceDocumentId(document.target),
    document,
    contents: document.contents,
    format: document.format,
    dirty: false,
    saving: false,
    externalChanged: false,
    externalDocument: null,
    error: null,
    selections: [],
    scrollTop: 0,
    focusRevision: 0,
    renderRevision: 0,
  }
}

function remapDraftTarget(target: DocumentTarget, sessionId: string): DocumentTarget {
  switch (target.kind) {
    case 'local': return { ...target, sessionId }
    case 'gitWorktree': return { ...target, sessionId }
    case 'gitIndex': return { ...target, sessionId }
    case 'scratch': return { ...target, sourceSessionId: sessionId }
  }
}

function draftEntryName(target: DocumentTarget) {
  return target.kind === 'scratch' ? target.sourceEntryId : target.entryId
}

function revisionsEqual(left: EditableDocument['revision'], right: EditableDocument['revision']) {
  return left.sha256 === right.sha256 && left.size === right.size &&
    left.modifiedNs === right.modifiedNs && left.gitOid === right.gitOid && left.indexOid === right.indexOid
}

function formatsEqual(left: DocumentFormat, right: DocumentFormat) {
  return left.encoding === right.encoding && left.lineEnding === right.lineEnding &&
    left.hasTrailingNewline === right.hasTrailingNewline && left.mode === right.mode
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export const workspaceDocumentController = new DocumentController()

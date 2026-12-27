import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { DocumentController } from './document-controller'
import { documentWorkspace, workspaceDocumentId } from './document-store'
import type { DocumentTarget, EditableDocument } from '../workspace-types'

const target = (entryId: string): DocumentTarget => ({ kind: 'local', sessionId: 'test', entryId, side: 'right' })
function documentFor(target: DocumentTarget): EditableDocument {
  return {
    target, name: 'file.ts', displayPath: 'file.ts', contents: 'original',
    cacheKey: workspaceDocumentId(target), readOnly: false,
    revision: { sha256: 'hash', size: 8, modifiedNs: null, gitOid: null, indexOid: null },
    format: { encoding: 'utf8', lineEnding: 'lf', hasTrailingNewline: false, mode: null },
  }
}
function controllerWithPendingReads() {
  const pending = new Map<string, () => void>()
  const api = {
    open: (target: DocumentTarget) => new Promise<EditableDocument>(resolve =>
      pending.set(workspaceDocumentId(target), () => resolve(documentFor(target)))),
  } as ConstructorParameters<typeof DocumentController>[0]
  return { controller: new DocumentController(api), finish: (target: DocumentTarget) => pending.get(workspaceDocumentId(target))!() }
}
beforeEach(() => documentWorkspace.set({
  mode: 'review', activeDocumentId: null, documents: new Map(), recoveredDrafts: [], loading: false,
}))
afterEach(() => vi.unstubAllGlobals())
describe('document switching', () => {
  it('keeps text typed into a file that is opened a second time meanwhile', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const reads: Array<() => void> = []
    const api = {
      open: (target: DocumentTarget) => new Promise<EditableDocument>((resolve) => reads.push(() => resolve(documentFor(target)))),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const opened = [controller.open(target('first')), controller.open(target('first'))]
    reads[1]!()
    const { id } = await opened[1]!
    controller.updateContents(id, 'typed')
    reads[0]!()
    await opened[0]
    expect(get(documentWorkspace).documents.get(id)).toMatchObject({ contents: 'typed', dirty: true })
    controller.dispose()
  })
  it.each([[false, ['new']], [true, ['old']]])('always has a draft of a restored text on disk (disk full: %s)', async (full, left) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const stored = new Set(['old'])
    const document = documentFor(target('first'))
    const api = {
      open: async () => document,
      loadDraft: async () => ({
        id: 'old', target: document.target, contents: 'typed', format: document.format,
        originalRevision: document.revision, selections: [], scrollTop: 0,
      }),
      saveDraft: async () => {
        if (full) throw new Error('disk full')
        stored.add('new')
        return { id: 'new' }
      },
      deleteDraft: async (id: string) => { stored.delete(id); expect(stored.size).toBeGreaterThan(0) },
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    await controller.restoreDraft('old', 'test')
    expect([...stored]).toEqual(left)
    controller.dispose()
  })
  it('preserves edits made while a save is in flight', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    let completeSave!: () => void
    const document = documentFor(target('first'))
    const api = {
      open: async () => document,
      save: (request: { contents: string }) => new Promise(resolve => {
        completeSave = () => resolve({ ok: true, value: { document: { ...document, contents: request.contents } } })
      }),
      saveDraft: async () => {}, deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const state = await controller.open(document.target)
    controller.updateContents(state.id, 'saved draft')
    const saving = controller.save(state.id)
    controller.updateContents(state.id, 'newer unsaved draft')
    completeSave()
    await saving
    expect(get(documentWorkspace).documents.get(state.id)).toMatchObject({
      contents: 'newer unsaved draft', dirty: true, saving: false,
      document: { contents: 'saved draft' },
    })
    controller.dispose()
  })
  it('ends the saving state and shows the reason when saving all files throws', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const document = documentFor(target('first'))
    const api = {
      open: async () => document,
      saveAll: async () => { throw new Error('disk full') },
      saveDraft: async () => {}, deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const state = await controller.open(document.target)
    controller.updateContents(state.id, 'draft')

    await expect(controller.saveAll()).rejects.toThrow('disk full')

    expect(get(documentWorkspace).documents.get(state.id)).toMatchObject({
      contents: 'draft', dirty: true, saving: false, error: 'disk full',
    })
    controller.dispose()
  })
  it('saves a last line break that was added or removed', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const formats: unknown[] = []
    const api = {
      open: async (item: DocumentTarget) => documentFor(item),
      save: async (request: { format: { hasTrailingNewline: boolean } }) => {
        formats.push(request.format.hasTrailingNewline)
        return { ok: false, error: { code: 'READ_ONLY_SOURCE' } }
      },
      saveDraft: async () => {}, deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const { id } = await controller.open(target('first'))
    for (const contents of ['original\n', 'changed']) {
      controller.updateContents(id, contents)
      await controller.save(id)
    }
    controller.updateContents(id, 'original')

    expect(formats).toEqual([true, false])
    expect(get(documentWorkspace).documents.get(id)?.dirty).toBe(false)
    controller.dispose()
  })
  it('ends the saving state of every copy when saving one of them throws', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const api = {
      open: async (item: DocumentTarget) => ({ ...documentFor(item), readOnly: true }),
      saveAs: async () => { throw new Error('disk full') },
      saveDraft: async () => {}, deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    for (const name of ['first', 'second']) {
      controller.updateContents((await controller.open(target(name))).id, 'draft')
    }

    await expect(controller.saveAll()).rejects.toThrow('disk full')

    expect(Array.from(get(documentWorkspace).documents.values(), (item) => item.saving)).toEqual([false, false])
    controller.dispose()
  })
  it('keeps the most recently selected file active when reads finish out of order', async () => {
    const { controller, finish } = controllerWithPendingReads()
    const first = controller.open(target('first'))
    const second = controller.open(target('second'))
    finish(target('second')); await second
    finish(target('first')); await first
    expect(get(documentWorkspace).activeDocumentId).toBe(workspaceDocumentId(target('second')))
    expect(get(documentWorkspace).documents.size).toBe(2)
    controller.dispose()
  })
  it('does not return to edit mode after the user turns editing off', async () => {
    const { controller, finish } = controllerWithPendingReads()
    const opening = controller.open(target('first'))
    controller.cancelPendingOpen()
    finish(target('first')); await opening
    expect(get(documentWorkspace).mode).toBe('review')
    expect(get(documentWorkspace).activeDocumentId).toBeNull()
    controller.dispose()
  })
})

describe('drafts on disk', () => {
  /** Keeps the drafts like the main process does: one per document, the last write wins. */
  function controllerWithDrafts(overrides: Record<string, unknown> = {}) {
    const drafts = new Map<string, string>()
    const api = {
      open: async (item: DocumentTarget) => documentFor(item),
      save: async (request: { target: DocumentTarget; contents: string }) => (
        { ok: true, value: { document: { ...documentFor(request.target), contents: request.contents } } }
      ),
      saveAll: async (request: { documents: Array<{ target: DocumentTarget; contents: string }> }) => (
        { ok: true, value: request.documents.map((item) => ({ ...documentFor(item.target), contents: item.contents })) }
      ),
      saveDraft: async (draft: { target: DocumentTarget; contents: string }) => {
        const id = `draft of ${workspaceDocumentId(draft.target)}`
        drafts.set(id, draft.contents)
        return { id }
      },
      deleteDraft: async (id: string) => { drafts.delete(id) },
      ...overrides,
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    return { controller: new DocumentController(api), drafts }
  }
  const contents = (drafts: Map<string, string>) => Array.from(drafts.values())

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
  })
  afterEach(() => vi.useRealTimers())

  it('are deleted once the text is saved', async () => {
    const { controller, drafts } = controllerWithDrafts()
    const ids: string[] = []
    for (const name of ['first', 'second', 'third']) {
      ids.push((await controller.open(target(name))).id)
      controller.updateContents(ids.at(-1)!, `typed in ${name}`)
    }
    await vi.advanceTimersByTimeAsync(1500)
    expect(drafts.size).toBe(3)

    await controller.save(ids[0]!)
    await vi.advanceTimersByTimeAsync(0)
    expect(contents(drafts)).toEqual(['typed in second', 'typed in third'])
    await controller.saveAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(contents(drafts)).toEqual([])
    controller.dispose()
  })
  it('are written while two documents are typed in without a pause', async () => {
    const { controller, drafts } = controllerWithDrafts()
    const ids = [(await controller.open(target('first'))).id, (await controller.open(target('second'))).id]
    for (let time = 0; time < 12_000; time += 100) {
      controller.updateContents(ids[0]!, `first ${time}`)
      if (time >= 1000) controller.updateContents(ids[1]!, `second ${time}`)
      await vi.advanceTimersByTimeAsync(100)
      if (time === 2800) expect(contents(drafts)).toEqual([])
      if (time === 2900) expect(contents(drafts)).toEqual(['first 2900'])
      if (time === 3900) expect(contents(drafts)).toEqual(['first 2900', 'second 3900'])
    }
    expect(contents(drafts)).toEqual(['first 11900', 'second 9900'])
    controller.dispose()
  })
  for (const end of ['save', 'undo', 'discard', 'reload'] as const) {
    for (const time of [2900, 3000, 3010]) {
      it(`leave nothing behind after a ${end} ${time} ms into typing without a pause`, async () => {
        const { controller, drafts } = controllerWithDrafts({
          saveDraft: async (draft: { contents: string }) => {
            await new Promise((resolve) => setTimeout(resolve, 50))
            drafts.set('draft', draft.contents)
            return { id: 'draft' }
          },
        })
        const { id } = await controller.open(target('first'))
        for (let typed = 0; typed < 2900; typed += 100) {
          controller.updateContents(id, `typed ${typed}`)
          await vi.advanceTimersByTimeAsync(100)
        }
        controller.updateContents(id, 'last')
        await vi.advanceTimersByTimeAsync(time - 2900)
        if (end === 'save') await controller.save(id)
        else if (end === 'undo') controller.updateContents(id, 'original')
        else if (end === 'discard') controller.close(id, true)
        else await controller.reloadExternal(id)
        await vi.advanceTimersByTimeAsync(5000)
        expect(contents(drafts)).toEqual([])

        // The next typing has its own 3 seconds.
        await controller.open(target('first'))
        for (let typed = 0; typed < 2900; typed += 100) {
          controller.updateContents(id, `again ${typed}`)
          await vi.advanceTimersByTimeAsync(100)
        }
        expect(contents(drafts)).toEqual([])
        controller.dispose()
      })
    }
  }
  it('are deleted when the edit is undone or discarded', async () => {
    const { controller, drafts } = controllerWithDrafts()
    const first = await controller.open(target('first'))
    const second = await controller.open(target('second'))
    controller.updateContents(first.id, 'typed')
    controller.updateContents(second.id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)

    controller.updateContents(first.id, 'original')
    controller.close(second.id, true)
    await vi.advanceTimersByTimeAsync(0)
    expect(contents(drafts)).toEqual([])
    controller.dispose()
  })
  it('are gone from the disk once settled ends', async () => {
    let endWrite!: () => void
    const deleted: string[] = []
    const { controller } = controllerWithDrafts({
      saveDraft: () => new Promise((resolve) => { endWrite = () => resolve({ id: 'draft' }) }),
      deleteDraft: async (id: string) => {
        await new Promise((resolve) => setTimeout(resolve, 50))
        deleted.push(id)
      },
    })
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)
    controller.close(id, true)
    const waiting = controller.settled().then(() => [...deleted])
    endWrite()
    await vi.advanceTimersByTimeAsync(100)
    expect(await waiting).toEqual(['draft'])
    controller.dispose()
  })
  it('of files undone while others are deleted are gone too once settled ends', async () => {
    const { controller, drafts } = controllerWithDrafts({
      deleteDraft: async (id: string) => {
        if (id.includes('second')) await new Promise((resolve) => setTimeout(resolve, 50))
        drafts.delete(id)
      },
    })
    const [first, second] = [await controller.open(target('first')), await controller.open(target('second'))]
    controller.updateContents(first.id, 'typed')
    controller.updateContents(second.id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)
    controller.close(first.id, true)
    const waiting = controller.settled().then(() => contents(drafts))
    controller.close(second.id, true)
    await vi.advanceTimersByTimeAsync(100)
    expect(await waiting).toEqual([])
    controller.dispose()
  })
  it('stay when the save fails', async () => {
    const { controller, drafts } = controllerWithDrafts({
      save: async () => ({ ok: false, error: { code: 'STALE_DOCUMENT' } }),
    })
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)

    await controller.save(id)
    await vi.advanceTimersByTimeAsync(1500)
    expect(contents(drafts)).toEqual(['typed'])
    controller.dispose()
  })
  it('stay for text typed while the save was running', async () => {
    let completeSave!: () => void
    const { controller, drafts } = controllerWithDrafts({
      save: (request: { contents: string }) => new Promise((resolve) => {
        completeSave = () => resolve({ ok: true, value: { document: { ...documentFor(target('first')), contents: request.contents } } })
      }),
    })
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)
    const saving = controller.save(id)
    controller.updateContents(id, 'typed and more')
    completeSave()
    await saving
    expect(contents(drafts)).toEqual(['typed'])

    await vi.advanceTimersByTimeAsync(1500)
    expect(contents(drafts)).toEqual(['typed and more'])
    controller.dispose()
  })
  it('stay when newer typing was stored before a slow older write ended', async () => {
    const drafts: string[] = []
    let endFirstWrite!: () => void
    const { controller } = controllerWithDrafts({
      saveDraft: (draft: { contents: string }) => new Promise((resolve) => {
        drafts.splice(0, 1, draft.contents)
        if (draft.contents === 'typed') endFirstWrite = () => resolve({ id: 'draft' })
        else resolve({ id: 'draft' })
      }),
      deleteDraft: async () => { drafts.length = 0 },
    })
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    await vi.advanceTimersByTimeAsync(1500)
    await controller.save(id)
    controller.updateContents(id, 'typed again')
    await vi.advanceTimersByTimeAsync(1500)
    endFirstWrite()
    await vi.advanceTimersByTimeAsync(0)
    expect(drafts).toEqual(['typed again'])
    controller.dispose()
  })
})

describe('changes by other programs', () => {
  const changed = (contents: string): EditableDocument => ({
    ...documentFor(target('first')), contents,
    revision: { ...documentFor(target('first')).revision, sha256: contents },
  })
  async function openWithPendingRead() {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const reads: Array<(document: EditableDocument) => void> = []
    let opened = false
    const api = {
      open: (item: DocumentTarget) => {
        if (opened) return new Promise<EditableDocument>((resolve) => reads.push(resolve))
        opened = true
        return Promise.resolve(documentFor(item))
      },
      save: async (request: { contents: string }) => ({ ok: true, value: { document: changed(request.contents) } }),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const { id } = await controller.open(target('first'))
    return { controller, id, reads, state: () => get(documentWorkspace).documents.get(id) }
  }

  it('do not replace text typed while the file is read', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    const handling = controller.handleExternalChange(target('first'))
    controller.updateContents(id, 'typed')
    reads[0]!(changed('foreign'))
    await handling
    expect(state()).toMatchObject({ contents: 'typed', dirty: true, externalChanged: true })
    controller.dispose()
  })
  it('do not replace text typed while "Reload from disk" reads the file', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    controller.updateContents(id, 'typed')
    const reloading = controller.reloadExternal(id)
    controller.updateContents(id, 'typed and more')
    reads[0]!(changed('foreign'))
    await reloading
    expect(state()).toMatchObject({ contents: 'typed and more', dirty: true })
    controller.dispose()
  })
  it('do not undo typing while a save is running', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    let file = documentFor(target('first'))
    let endSave!: () => void
    const api = {
      open: async () => file,
      save: () => new Promise((resolve) => { endSave = () => resolve({ ok: true, value: { document: file } }) }),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    const saving = controller.save(id)
    controller.updateContents(id, 'original')
    const settled = controller.settled().then(() => get(documentWorkspace).documents.get(id)?.dirty)
    // The watcher reports the file that Diffly itself has just written.
    file = changed('typed')
    await controller.handleExternalChange(target('first'))
    endSave()
    await saving
    expect(await settled).toBe(true)
    expect(get(documentWorkspace).documents.get(id)).toMatchObject({ contents: 'original', dirty: true, externalChanged: false })
    controller.dispose()
  })
  it('are no longer offered when the file is back in its old version', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    controller.updateContents(id, 'typed')
    for (const [index, version] of [changed(''), documentFor(target('first'))].entries()) {
      const handling = controller.handleExternalChange(target('first'))
      reads[index]!(version)
      await handling
    }
    expect(state()).toMatchObject({ contents: 'typed', dirty: true, externalChanged: false, externalDocument: null })
    controller.dispose()
  })
  it('are reported again when a restored draft is restored a second time', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const document = documentFor(target('first'))
    let draft: unknown = {
      id: 'draft', target: document.target, contents: 'typed', format: document.format,
      originalRevision: { ...document.revision, sha256: 'older' }, selections: [], scrollTop: 0,
    }
    const api = {
      open: async () => ({ ...document, contents: 'foreign' }),
      loadDraft: async () => draft,
      saveDraft: async (request: object) => { draft = { ...request, id: 'draft' }; return { id: 'draft' } },
      deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const first = new DocumentController(api)
    await first.restoreDraft('draft', 'test')
    await vi.advanceTimersByTimeAsync(1500)
    first.dispose()
    // The app ended before the text was saved.
    documentWorkspace.update((state) => ({ ...state, documents: new Map() }))
    const second = new DocumentController(api)
    expect(await second.restoreDraft('draft', 'test')).toMatchObject({ contents: 'typed', externalChanged: true })
    second.dispose()
    vi.useRealTimers()
  })
  it('are still reported for a restored draft when the file is reported again or was gone for a while', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const document = documentFor(target('first'))
    let file: EditableDocument = { ...document, contents: 'foreign' }
    const api = {
      open: async () => file,
      loadDraft: async () => ({
        id: 'draft', target: document.target, contents: 'typed', format: document.format,
        originalRevision: { ...document.revision, sha256: 'older' }, selections: [], scrollTop: 0,
      }),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const restored = await controller.restoreDraft('draft', 'test')
    const foreign = file
    for (const version of [foreign, changed(''), foreign]) {
      file = version
      await controller.handleExternalChange(target('first'))
    }
    expect(get(documentWorkspace).documents.get(restored!.id)).toMatchObject({
      contents: 'typed', externalChanged: true, externalDocument: { contents: 'foreign' },
    })
    await controller.reloadExternal(restored!.id)
    expect(get(documentWorkspace).documents.get(restored!.id)).toMatchObject({ contents: 'foreign', externalChanged: false })
    controller.dispose()
  })
  it('are still reported when Save All ends after them', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    let file = documentFor(target('first'))
    let endSave!: () => void
    const api = {
      open: async () => file,
      saveAll: () => new Promise((resolve) => { endSave = () => resolve({ ok: true, value: [changed('typed')] }) }),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const { id } = await controller.open(target('first'))
    controller.updateContents(id, 'typed')
    const saving = controller.saveAll()
    file = changed('foreign')
    await controller.handleExternalChange(target('first'))
    endSave()
    await saving
    await vi.waitFor(() => expect(get(documentWorkspace).documents.get(id)?.contents).toBe('foreign'))
    controller.dispose()
  })
  it('are loaded in their newest version by "Reload from disk"', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    controller.updateContents(id, 'typed')
    const reloading = controller.reloadExternal(id)
    const handling = controller.handleExternalChange(target('first'))
    reads[1]!(changed('newest'))
    await handling
    reads[0]!(changed('older'))
    await reloading
    expect(state()).toMatchObject({ contents: 'newest', dirty: false })
    controller.dispose()
  })
  it('offer the newest version when the reads end out of order', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    controller.updateContents(id, 'typed')
    const handling = [controller.handleExternalChange(target('first')), controller.handleExternalChange(target('first'))]
    reads[1]!(changed('newest'))
    reads[0]!(changed('older'))
    await Promise.all(handling)
    expect(state()?.externalDocument?.contents).toBe('newest')
    controller.dispose()
  })
  it('are offered, not loaded, while a copy is saved', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    let endCopy!: () => void
    let file = documentFor(target('first'))
    const api = {
      open: async () => file,
      saveAs: () => new Promise((resolve) => { endCopy = () => resolve({ canceled: false }) }),
      saveDraft: async () => ({ id: 'draft' }), deleteDraft: async () => {},
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    const controller = new DocumentController(api)
    const { id } = await controller.open(target('first'))
    const copying = controller.saveAs(id)
    file = changed('foreign')
    await controller.handleExternalChange(target('first'))
    endCopy()
    await copying
    expect(get(documentWorkspace).documents.get(id)).toMatchObject({
      contents: 'original', dirty: false, saving: false,
      externalChanged: true, externalDocument: { contents: 'foreign' },
    })
    controller.dispose()
  })
  it('do not bring back older text when a save ends while the file is read', async () => {
    const { controller, id, reads, state } = await openWithPendingRead()
    const handling = controller.handleExternalChange(target('first'))
    controller.updateContents(id, 'saved')
    await controller.save(id)
    reads[0]!(changed('older'))
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    reads[1]!(changed('saved'))
    await handling
    expect(state()).toMatchObject({ contents: 'saved', dirty: false, externalChanged: false })
    controller.dispose()
  })
})

describe('recovered drafts', () => {
  const recovered = (id: string, place: 'here' | 'elsewhere' | 'unknown') =>
    ({ id, target: target('first'), updatedAt: '', size: 1, place, path: place === 'elsewhere' ? '/other/first' : 'first' })
  function controllerWithRecovered(lists: Record<string, ReturnType<typeof recovered>[] | Promise<ReturnType<typeof recovered>[]>>, canceled = false) {
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    const texts = new Map(['a', 'b'].map((id) => [id, `text of ${id}`]))
    const copies: string[] = []
    const api = {
      open: async (target: DocumentTarget) => documentFor(target),
      listDrafts: async (sessionId: string) => lists[sessionId]!,
      loadDraft: async (id: string) => ({
        id, target: target('first'), contents: texts.get(id), format: documentFor(target('first')).format,
        originalRevision: documentFor(target('first')).revision, selections: [], scrollTop: 0,
      }),
      saveDraft: async () => ({ id: 'new' }),
      deleteDraft: async (id: string) => { texts.delete(id) },
      saveAs: async ({ contents, suggestedName }: { contents: string; suggestedName: string }) => {
        copies.push(`${suggestedName}: ${contents}`)
        return { canceled }
      },
    } as unknown as ConstructorParameters<typeof DocumentController>[0]
    return { controller: new DocumentController(api), texts, copies }
  }

  it('refuses to restore a draft of another comparison', async () => {
    const { controller, texts } = controllerWithRecovered({ test: [recovered('a', 'elsewhere')] })
    await controller.loadRecoveryIndex('test')
    expect(await controller.restoreDraft('a', 'test')).toBeNull()
    expect(get(documentWorkspace).documents.size).toBe(0)
    expect(get(documentWorkspace).recoveredDrafts).toHaveLength(1)
    expect([...texts.keys()]).toEqual(['a', 'b'])
  })

  it.each([[true, ['a', 'b']], [false, ['b']]])('keeps the draft of a copy unless it was saved (canceled: %s)', async (canceled, left) => {
    const { controller, texts, copies } = controllerWithRecovered({ test: [recovered('a', 'elsewhere')] }, canceled)
    await controller.loadRecoveryIndex('test')
    expect(await controller.saveRecoveredDraftCopies(['a'])).toBe(!canceled)
    expect(copies).toEqual(['first: text of a'])
    expect([...texts.keys()]).toEqual(left)
    expect(get(documentWorkspace).recoveredDrafts).toHaveLength(canceled ? 1 : 0)
  })

  it('keeps a second draft of a file whose text is open already', async () => {
    const { controller, texts } = controllerWithRecovered({ test: [recovered('a', 'here'), recovered('b', 'unknown')] })
    await controller.loadRecoveryIndex('test')
    const restored = await controller.restoreDraft('a', 'test')
    expect(await controller.restoreDraft('b', 'test')).toBeNull()
    expect(get(documentWorkspace).documents.get(restored!.id)?.contents).toBe('text of a')
    expect(get(documentWorkspace).recoveredDrafts.map((draft) => draft.id)).toEqual(['b'])
    expect([...texts.keys()]).toEqual(['b'])
    controller.dispose()
  })

  it('keeps a draft whose comparison was left while its file was read', async () => {
    const { controller, texts } = controllerWithRecovered({ test: [recovered('a', 'here')] })
    await controller.loadRecoveryIndex('test')
    let open = true
    const restored = controller.restoreDraft('a', 'test', () => open)
    open = false
    expect(await restored).toBeNull()
    expect(get(documentWorkspace).documents.size).toBe(0)
    expect([...texts.keys()]).toEqual(['a', 'b'])
  })

  it('ignores the list of a comparison that was left meanwhile', async () => {
    let endList!: () => void
    const late = new Promise<ReturnType<typeof recovered>[]>((resolve) => { endList = () => resolve([recovered('b', 'here')]) })
    const { controller } = controllerWithRecovered({ left: late, test: [recovered('a', 'here')] })
    const first = controller.loadRecoveryIndex('left')
    await controller.loadRecoveryIndex('test')
    endList()
    expect(await first).toEqual([])
    expect(get(documentWorkspace).recoveredDrafts.map((draft) => draft.id)).toEqual(['a'])
  })
})

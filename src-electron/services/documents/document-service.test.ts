import type { FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import type { SaveDocumentsRequest } from '../../../src/lib/workspace-types'
import { DiffSessionService } from '../diff/diff-session-service'
import { runGit } from '../git/git-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { sha256 } from './document-revision'
import { DocumentService } from './document-service'
import { DocumentWatchService } from './document-watch-service'
import { writeDocumentAs } from './document-writer'
import { replaceFile } from '../atomic-file'

const roots: string[] = []
const sessionsToDispose: Array<{ service: DiffSessionService; sessionId: string }> = []

afterEach(() => {
  for (const { service, sessionId } of sessionsToDispose.splice(0)) {
    service.dispose(sessionId)
  }
})

// Not after each test: some run at the same time.
afterAll(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })))
})

describe('DocumentService integration', () => {
  it('edits the Git index without modifying the working tree', async () => {
    const root = await gitRepository()
    const path = join(root, 'file.txt')
    await writeFile(path, 'staged\n')
    await runGit(root, ['add', '--', 'file.txt'])
    await writeFile(path, 'working tree\n')

    const sessions = new DiffSessionService({
      localProvider: new LocalProvider(),
      gitProvider: new GitProvider(),
    })
    const source: DiffSource = {
      kind: 'git',
      repoPath: root,
      repositoryRoot: root,
      selection: { kind: 'workingTree', initialScope: 'staged' },
    }
    const session = await sessions.create(source, { ignoreCase: false, ignoreWhitespace: false })
    sessionsToDispose.push({ service: sessions, sessionId: session.sessionId })
    const entry = session.entries.find((item) => item.scope === 'staged' && item.path === 'file.txt')!
    const documents = new DocumentService(sessions)
    const target = { kind: 'gitIndex' as const, sessionId: session.sessionId, entryId: entry.id }
    const opened = await documents.open(target)
    const result = await documents.save({
      target,
      contents: 'edited index\n',
      expectedRevision: opened.revision,
    })

    expect(result.ok).toBe(true)
    expect((await runGit(root, ['show', ':file.txt'])).stdout).toBe('edited index\n')
    expect(await readFile(path, 'utf8')).toBe('working tree\n')
  })

  it('returns STALE_DOCUMENT when the index changed after loading', async () => {
    const root = await gitRepository()
    const path = join(root, 'file.txt')
    await writeFile(path, 'staged\n')
    await runGit(root, ['add', '--', 'file.txt'])
    const sessions = new DiffSessionService({
      localProvider: new LocalProvider(),
      gitProvider: new GitProvider(),
    })
    const source: DiffSource = {
      kind: 'git',
      repoPath: root,
      repositoryRoot: root,
      selection: { kind: 'workingTree', initialScope: 'staged' },
    }
    const session = await sessions.create(source, { ignoreCase: false, ignoreWhitespace: false })
    sessionsToDispose.push({ service: sessions, sessionId: session.sessionId })
    const entry = session.entries.find((item) => item.scope === 'staged' && item.path === 'file.txt')!
    const documents = new DocumentService(sessions)
    const target = { kind: 'gitIndex' as const, sessionId: session.sessionId, entryId: entry.id }
    const opened = await documents.open(target)
    await writeFile(path, 'external index\n')
    await runGit(root, ['add', '--', 'file.txt'])

    const result = await documents.save({
      target,
      contents: 'draft\n',
      expectedRevision: opened.revision,
    })
    expect(result).toEqual(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: 'STALE_DOCUMENT' }),
    }))
    expect((await runGit(root, ['show', ':file.txt'])).stdout).toBe('external index\n')
  })

  it.each([
    ['saves', 'staged', false], ['saves', 'committed', false], ['refuses', 'staged', true],
  ])('%s a working file that was %s after loading (changed too: %s)', async (_, action, changed) => {
    const root = await gitRepository()
    const path = join(root, 'file.txt')
    await writeFile(path, 'working tree\n')
    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create(
      { kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' } },
      { ignoreCase: false, ignoreWhitespace: false },
    )
    sessionsToDispose.push({ service: sessions, sessionId: session.sessionId })
    const entry = session.entries.find((item) => item.path === 'file.txt')!
    const documents = new DocumentService(sessions)
    const target = { kind: 'gitWorktree' as const, sessionId: session.sessionId, entryId: entry.id }
    const { revision } = await documents.open(target)
    if (changed) await writeFile(path, 'from another program\n')
    await runGit(root, ['add', '--', 'file.txt'])
    if (action === 'committed') await runGit(root, ['commit', '-m', 'change'])

    const saved = await documents.save({ target, contents: 'typed\n', expectedRevision: revision })
    expect(saved.ok).toBe(!changed)
    expect((await documents.saveAll({
      documents: [{ target, contents: 'typed again\n', expectedRevision: saved.ok ? saved.value.document.revision : revision }],
    })).ok).toBe(!changed)
    expect(await readFile(path, 'utf8')).toBe(changed ? 'from another program\n' : 'typed again\n')
  })
})

vi.mock('../atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../atomic-file')>()
  return { ...actual, replaceFile: vi.fn(actual.replaceFile) }
})

describe('DocumentService saveAll', () => {
  it('names the files that stay changed when they cannot be put back', async () => {
    const text = (path: string) => ({
      target: { kind: 'local' as const, sessionId: 'session', entryId: path, side: 'right' as const },
      displayPath: path,
      contents: `old ${path}`,
      revision: { sha256: path },
      format: { encoding: 'utf8', lineEnding: 'lf' },
    })
    const restored: string[] = []
    const sessions = {
      openDocument: async (target: { entryId: string }) => text(target.entryId),
      saveDocument: async (request: { target: { entryId: string }; contents: string }) => {
        const path = request.target.entryId
        if (path === 'c.txt') throw new Error('disk full')
        if (request.contents.startsWith('old')) {
          if (path === 'b.txt') throw new Error('locked')
          restored.push(path)
        }
        return { ...text(path), contents: request.contents, revision: { sha256: sha256(Buffer.from(request.contents)) } }
      },
    } as unknown as DiffSessionService
    const request = {
      documents: ['a.txt', 'b.txt', 'c.txt'].map((path) => ({
        target: text(path).target, contents: `new ${path}`, expectedRevision: text(path).revision, overwrite: true,
      })),
    } as unknown as SaveDocumentsRequest

    await expect(new DocumentService(sessions).saveAll(request)).rejects.toThrow(/disk full.*b\.txt/)
    expect(restored).toEqual(['a.txt'])
  })
})

describe('DocumentService saveAll with real files', () => {
  it('leaves a file alone that another program changed after it was saved', async () => {
    const { documents, root, sessionId, target } = await watchedFile()
    const left = { ...target, side: 'left' as const }
    const rightPath = join(root, 'right', 'file.txt')
    const [first, second] = [await documents.open(target), await documents.open(left)]
    const save = DiffSessionService.prototype.saveDocument
    const spy = vi.spyOn(DiffSessionService.prototype, 'saveDocument').mockImplementation(async function (this: DiffSessionService, request) {
      if (request.target.kind === 'local' && request.target.side === 'left') {
        await writeFile(rightPath, 'changed by another program\n')
        throw new Error('disk full')
      }
      return save.call(this, request)
    })

    const result = documents.saveAll({
      documents: [
        { target, contents: 'mine\n', expectedRevision: first.revision },
        { target: left, contents: 'mine too\n', expectedRevision: second.revision },
      ],
    })

    await expect(result).rejects.toThrow('file.txt')
    expect(await readFile(rightPath, 'utf8')).toBe('changed by another program\n')
    spy.mockRestore()
    documents.disposeSession(sessionId)
  })
})

describe('DocumentService saveAll and a change right after the write', () => {
  it.each(['changed by another program\n', 'mine\n\n'])('does not take the text %j of another program for its own', async (foreign) => {
    const { documents, root, sessionId, target } = await watchedFile()
    const left = { ...target, side: 'left' as const }
    const rightPath = join(root, 'right', 'file.txt')
    const [first, second] = [await documents.open(target), await documents.open(left)]
    const save = DiffSessionService.prototype.saveDocument
    const spy = vi.spyOn(DiffSessionService.prototype, 'saveDocument').mockImplementation(async function (this: DiffSessionService, request) {
      if (request.target.kind === 'local' && request.target.side === 'left') throw new Error('disk full')
      await save.call(this, request)
      // The other program is faster than the read that follows the write.
      await writeFile(rightPath, foreign)
      return this.openDocument(request.target)
    })

    const result = documents.saveAll({
      documents: [
        { target, contents: 'mine\n', expectedRevision: first.revision },
        { target: left, contents: 'mine too\n', expectedRevision: second.revision },
      ],
    })

    await expect(result).rejects.toThrow('file.txt')
    expect(await readFile(rightPath, 'utf8')).toBe(foreign)
    spy.mockRestore()
    documents.disposeSession(sessionId)
  })
})

describe('DocumentService watches', () => {
  // An exception in a watch callback has no caller, so the test run fails with it.
  // The concurrent tests mostly wait, each for its own files.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400))

  it.concurrent('reports a change while the compare is open and none after it ended', async ({ expect }) => {
    const { documents, changes, sessionId, target, path } = await watchedFile()
    await writeFile(path, 'changed by another program\n')
    await expect.poll(() => changes.length).toBeGreaterThan(0)

    // The change is still waiting for its report when the compare ends.
    await writeFile(path, 'changed again\n')
    await new Promise((resolve) => setTimeout(resolve, 40))
    documents.disposeSession(sessionId)
    changes.length = 0
    await writeFile(path, 'changed after the compare\n')
    await settle()

    expect(changes).toEqual([])
    expect(() => documents.open(target)).toThrow('Diff session was not found.')
  })

  it.concurrent('still reports changes by other programs after the file was saved', async ({ expect }) => {
    const { documents, changes, sessionId, target, path } = await watchedFile()
    for (const text of ['first', 'second']) {
      const { revision } = await documents.open(target)
      const result = await documents.save({ target, contents: `${text} save\n`, expectedRevision: revision })
      expect(result.ok).toBe(true)
      await settle()
      changes.length = 0

      await writeFile(path, `${text} change by another program\n`)
      await expect.poll(() => changes.length).toBeGreaterThan(0)
      await settle()
      const reported = changes.length
      await settle()
      expect(changes).toHaveLength(reported)
    }
    documents.disposeSession(sessionId)
  })

  it.concurrent('reports changes again when a deleted file comes back later', async ({ expect }) => {
    const { documents, changes, sessionId, path } = await watchedFile()
    await rm(path)
    await settle()
    changes.length = 0
    for (const text of ['back\n', 'changed after that\n']) {
      await writeFile(path, text)
      await expect.poll(() => changes.length, { timeout: 3000 }).toBeGreaterThan(0)
      await settle()
      changes.length = 0
    }
    documents.disposeSession(sessionId)
  })

  it.concurrent('reports changes of a file that was created by saving it', async ({ expect }) => {
    const { documents, changes, sessionId, target, path } = await watchedFile({ missing: true })
    const { revision } = await documents.open(target)
    expect(await documents.save({ target, contents: 'created\n', expectedRevision: revision })).toMatchObject({ ok: true })
    await expect.poll(() => changes.length, { timeout: 3000 }).toBeGreaterThan(0)
    await settle()
    changes.length = 0

    await writeFile(path, 'changed by another program\n')
    await expect.poll(() => changes.length).toBeGreaterThan(0)
    documents.disposeSession(sessionId)
  })

  it.concurrent('reports a file that comes back after a refresh dropped it from the compare', async ({ expect }) => {
    const { root, sessions, documents, changes, sessionId, path } = await watchedFile()
    await rm(path)
    await rm(join(root, 'left', 'file.txt'))
    await settle()
    await sessions.refresh(sessionId)
    changes.length = 0

    await writeFile(path, 'back\n')
    await expect.poll(() => changes, { timeout: 3000 }).toMatchObject([{ revision: { size: 5 } }])
    documents.disposeSession(sessionId)
  })

  it.concurrent('finds a file again whose watcher failed without a change event', async ({ expect }) => {
    const watchers = new DocumentWatchService()
    const { path } = await watchedFile()
    let changes = 0
    watchers.watch('failing', 'session', path, () => { changes += 1 })
    const { watcher } = (watchers as unknown as { watches: Map<string, { watcher: FSWatcher }> }).watches.get('failing')!
    watcher.emit('error', new Error('folder deleted'))

    await expect.poll(() => changes, { timeout: 3000 }).toBe(1)
    await writeFile(path, 'changed\n')
    await expect.poll(() => changes).toBe(2)
    watchers.dispose()
  })

  it('does not call a copy saved that another program overwrote at once', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'diffly-document-copy-')), 'copy.txt')
    roots.push(dirname(path))
    vi.mocked(replaceFile).mockImplementationOnce(async (_temp, filePath) => writeFile(filePath, 'foreign\n'))
    const format = { encoding: 'utf8', lineEnding: 'lf', hasTrailingNewline: true, mode: null } as const

    await expect(writeDocumentAs(path, 'mine\n', format)).rejects.toThrow('changed outside Diffly')
    expect((await writeDocumentAs(path, 'mine\n', format)).contents).toBe('mine\n')
    expect((await writeDocumentAs(path, 'a\r\nb\n', format)).contents).toBe('a\r\nb\n')
  })

  it('keeps mixed line endings on save, and unifies foreign ones in other files', async () => {
    const { documents, sessionId, target, path } = await watchedFile()
    const save = async (text: string, contents: string) => {
      await writeFile(path, text)
      const { revision, format } = await documents.open(target)
      const result = await documents.save({ target, contents, expectedRevision: revision, format })
      expect(result).toMatchObject({ ok: true, value: { document: { contents: await readFile(path, 'utf8') } } })
      return readFile(path, 'utf8')
    }
    expect(await save('one\r\ntwo\nthree\r\n', 'one\r\ntwo\nTHREE\r\n')).toBe('one\r\ntwo\nTHREE\r\n')
    expect(await save('one\r\ntwo\r\n', 'one\nnew\n')).toBe('one\r\nnew\r\n')

    // Every save starts with the format that the last one returned.
    await writeFile(path, 'one\r\ntwo\nthree\n')
    let document = await documents.open(target)
    for (const contents of ['one\r\ntwo\n', 'ONE\r\ntwo\n', 'ONE\r\n', 'one\r\n']) {
      const result = await documents.save({ target, contents, expectedRevision: document.revision, format: document.format })
      expect(await readFile(path, 'utf8')).toBe(contents)
      if (result.ok) document = result.value.document
    }
    documents.disposeSession(sessionId)
  })

  it('puts a file with mixed line endings back when Save All fails', async () => {
    const { documents, sessionId, target, path } = await watchedFile()
    const mixed = 'one\r\ntwo\n'
    await writeFile(path, mixed)
    const left = { ...target, side: 'left' as const }
    const { revision } = await documents.open(target)
    const other = await documents.open(left)
    const failing = vi.mocked(replaceFile).getMockImplementation()!
    vi.mocked(replaceFile).mockImplementationOnce(failing).mockRejectedValueOnce(new Error('disk full'))
    await expect(documents.saveAll({ documents: [
      { target, contents: 'ONE\r\n', expectedRevision: revision },
      { target: left, contents: 'changed\n', expectedRevision: other.revision },
    ] })).rejects.toThrow('disk full')
    expect(await readFile(path, 'utf8')).toBe(mixed)
    documents.disposeSession(sessionId)
  })

  it('does not call a file saved that another program overwrote at once', async () => {
    const { documents, sessionId, target, path } = await watchedFile()
    const { revision } = await documents.open(target)
    vi.mocked(replaceFile).mockImplementationOnce(async (_temp, filePath) => writeFile(filePath, 'foreign\n'))

    const result = await documents.save({ target, contents: 'mine\n', expectedRevision: revision })

    expect(result).toMatchObject({ ok: false, error: { code: 'STALE_DOCUMENT' } })
    expect(await readFile(path, 'utf8')).toBe('foreign\n')
    documents.disposeSession(sessionId)
  })

  it('survives that the folder of a watched file is deleted', async () => {
    const { documents, root, path, sessionId } = await watchedFile()
    await rm(join(root, 'right'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await settle()
    await expect(readFile(path)).rejects.toThrow('ENOENT')
    documents.disposeSession(sessionId)
  })
})

async function watchedFile({ missing = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'diffly-document-watch-'))
  roots.push(root)
  for (const side of ['left', 'right']) {
    await mkdir(join(root, side))
    if (side === 'left' || !missing) await writeFile(join(root, side, 'file.txt'), `${side}\n`)
  }
  const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
  const { sessionId, entries } = await sessions.create(
    { kind: 'local', compareMode: 'directory', leftPath: join(root, 'left'), rightPath: join(root, 'right') },
    { ignoreCase: false, ignoreWhitespace: false },
  )
  const documents = new DocumentService(sessions, new DocumentWatchService())
  const target = { kind: 'local' as const, sessionId, entryId: entries[0]!.id, side: 'right' as const }
  const changes: unknown[] = []
  documents.watch('watch', target, (change) => changes.push(change))
  return { root, sessions, documents, changes, sessionId, target, path: join(root, 'right', 'file.txt') }
}

async function gitRepository() {
  const root = await mkdtemp(join(tmpdir(), 'diffly-document-service-'))
  roots.push(root)
  await runGit(root, ['init'])
  await runGit(root, ['config', 'user.name', 'Diffly Test'])
  await runGit(root, ['config', 'user.email', 'diffly@example.test'])
  await writeFile(join(root, 'file.txt'), 'base\n')
  await runGit(root, ['add', '--', 'file.txt'])
  await runGit(root, ['commit', '-m', 'base'])
  return root
}

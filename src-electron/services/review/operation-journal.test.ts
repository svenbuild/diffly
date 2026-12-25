import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as atomicFile from '../atomic-file'
import { OperationJournal } from './operation-journal'

vi.mock('../atomic-file', { spy: true })

const MEBIBYTE = 1024 * 1024

describe('OperationJournal', () => {
  let directory: string
  const stored = async () => JSON.parse(await readFile(join(directory, 'operations.json'), 'utf8')) as {
    schemaVersion: number
    entries: Array<{ sessionId: string }>
  }

  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'diffly-journal-')) })
  afterEach(() => rm(directory, { recursive: true, force: true }))

  async function add(journal: OperationJournal, sessionId: string, contents: string) {
    const id = await journal.start({ kind: 'partialChange', sessionId, entryId: 'entry' }, null)
    await journal.complete(id, { type: 'file', contents })
    return id
  }

  // Both versions write this format. The pending entry is left over from a crash.
  it('starts with a journal file of v0.2.5 or v0.2.6 and drops the entries of the earlier run', async () => {
    const createdAt = '2026-12-01T10:00:00.000Z'
    const revision = { sha256: 'a'.repeat(64), size: 4, modifiedNs: '1', gitOid: null, indexOid: null }
    const document = {
      type: 'file', target: { kind: 'gitWorktree', sessionId: 'old', entryId: 'entry' }, contents: 'old\n',
      format: { encoding: 'utf8', lineEnding: 'lf', hasTrailingNewline: true, mode: 33188 }, afterRevision: revision,
    }
    await writeFile(join(directory, 'operations.json'), JSON.stringify({
      schemaVersion: 1,
      entries: [
        { kind: 'partialChange', sessionId: 'old', entryId: 'entry', id: '1', createdAt, payload: { state: 'complete', data: document } },
        { kind: 'partialChange', sessionId: 'old', entryId: 'entry', id: '2', createdAt, payload: { state: 'complete', data: { type: 'index', repositoryRoot: '/repo', path: 'a', before: null, afterOid: null } } },
        { kind: 'replaceAll', sessionId: 'old', entryId: null, id: '3', createdAt, payload: { state: 'complete', data: { type: 'documents', documents: [document] } } },
        { kind: 'conflictResolution', sessionId: 'old', entryId: 'entry', id: '4', createdAt, payload: { state: 'complete', data: { stages: [], working: { exists: false, bytes: '', mode: null }, repositoryRoot: '/repo', path: 'a' } } },
        { kind: 'partialChange', sessionId: 'old', entryId: 'entry', id: '5', createdAt, payload: { state: 'pending' } },
      ],
    }))
    const journal = new OperationJournal(directory)

    expect(await journal.latest('new')).toBeNull()
    const id = await add(journal, 'new', 'text')

    expect(await journal.latest('new')).toMatchObject({ id })
    expect(await stored()).toMatchObject({ schemaVersion: 1, entries: [{ id }] })
  })

  it('offers no undo for an operation that a crash has cut off, and goes on', async () => {
    await new OperationJournal(directory).start(
      { kind: 'partialChange', sessionId: 'crashed', entryId: 'entry' }, { type: 'file', contents: 'text' })
    const journal = new OperationJournal(directory)

    expect(await journal.latest('crashed')).toBeNull()
    const id = await add(journal, 'new', 'text')
    expect((await stored()).entries).toMatchObject([{ id }])
  })

  it('keeps the undo of two open comparisons apart', async () => {
    const journal = new OperationJournal(directory)
    const first = await add(journal, 'first', '1')
    const second = await add(journal, 'second', '2')

    expect(await journal.latest('first')).toMatchObject({ id: first })
    await journal.remove(first)
    expect(await journal.latest('first')).toBeNull()
    expect(await journal.latest('second')).toMatchObject({ id: second })
  })

  it('drops the oldest finished entries for a new one that needs the space', async () => {
    const journal = new OperationJournal(directory)
    await add(journal, 'oldest', 'x'.repeat(50 * MEBIBYTE))
    const running = await journal.start({ kind: 'partialChange', sessionId: 'running', entryId: 'entry' }, null)
    await add(journal, 'middle', 'x'.repeat(50 * MEBIBYTE))
    await add(journal, 'newest', 'x'.repeat(50 * MEBIBYTE))

    expect((await stored()).entries.map((entry) => entry.sessionId)).toEqual(['running', 'middle', 'newest'])
    await journal.complete(running, { type: 'file', contents: 'y' })
    expect(await journal.latest('running')).toMatchObject({ id: running })
  })

  it.each(['unreadable', 'deleted'])('keeps a finished operation when the file is %s', async (state) => {
    const journal = new OperationJournal(directory)
    const path = join(directory, 'operations.json')
    const id = await journal.start({ kind: 'partialChange', sessionId: 'open', entryId: 'entry' }, null)
    const contents = await readFile(path)
    await rm(path)
    if (state === 'unreadable') await mkdir(path)
    await journal.complete(id, { type: 'file', contents: 'only copy' })
    if (state === 'unreadable') {
      await rm(path, { recursive: true })
      await writeFile(path, contents)
    }

    expect(await journal.latest('open')).toMatchObject({ id, payload: { data: { contents: 'only copy' } } })
    await add(journal, 'other', 'text')
    expect(await journal.latest('open')).toMatchObject({ id })
  })

  it('forgets a failed operation although the disk was full', async () => {
    const journal = new OperationJournal(directory)
    const before = await add(journal, 'open', 'x'.repeat(10 * MEBIBYTE))
    const id = await journal.start({ kind: 'partialChange', sessionId: 'open', entryId: 'entry' }, 'x'.repeat(127 * MEBIBYTE))
    const full = vi.spyOn(atomicFile, 'replaceFile').mockRejectedValue(new Error('disk full'))
    await journal.complete(id, { type: 'file', contents: 'x'.repeat(127 * MEBIBYTE) })
    await expect(journal.fail(id)).rejects.toThrow('disk full')
    full.mockRestore()

    expect(await journal.latest('open')).toMatchObject({ id: before })
    await add(journal, 'other', 'text')
    expect((await stored()).entries.map((entry) => entry.sessionId)).toEqual(['open', 'other'])
  })

  it('drops no undo for an operation that fails', async () => {
    const journal = new OperationJournal(directory)
    for (let index = 0; index < 100; index += 1) await add(journal, `session ${index}`, 'text')

    await journal.fail(await journal.start({ kind: 'partialChange', sessionId: 'failed', entryId: 'entry' }, null))
    expect(await journal.latest('session 0')).not.toBeNull()
    await add(journal, 'finished', 'text')
    expect(await journal.latest('session 0')).toBeNull()
    expect(await journal.latest('session 1')).not.toBeNull()
  })
})

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { OperationJournalEntry } from '../../../src/lib/review-types'
import { replaceFile } from '../atomic-file'
import { isNotFound } from '../type-guards'

const MAX_ENTRIES = 100
const MAX_BYTES = 128 * 1024 * 1024

interface JournalFile {
  schemaVersion: 1
  entries: OperationJournalEntry[]
}

/**
 * Undo belongs to an open comparison, and its id is new in every run of the app.
 * So the file of an earlier run holds nothing that can still be undone: it is
 * never read, and the first write replaces it.
 */
export class OperationJournal {
  private queue: Promise<unknown> = Promise.resolve()
  private writtenInThisRun = false
  /** Started entries, without their undo data. */
  private readonly running = new Map<string, OperationJournalEntry>()
  /** Finished entries that are not in the file yet. The next write that works stores them. */
  private readonly unsaved = new Map<string, OperationJournalEntry>()
  /** Failed or undone entries that could not be removed from the file. The next write that works leaves them out. */
  private readonly failed = new Set<string>()
  private readonly path: string

  constructor(directory: string) {
    this.path = join(directory, 'operations.json')
  }

  /** Stores the undo data, so call it before the first file is changed. It throws if the data cannot be kept. */
  start(input: Omit<OperationJournalEntry, 'id' | 'createdAt' | 'payload'>, undo: unknown) {
    return this.enqueue(async () => {
      const entry: OperationJournalEntry = {
        ...input,
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        payload: { state: 'pending', data: undo },
      }
      assertFits(entry)
      const file = await this.read()
      file.entries.push(entry)
      await this.write(file)
      this.running.set(entry.id, { ...entry, payload: null })
      return entry.id
    })
  }

  /** The files are already changed, so a file that cannot be read or written must not cost the undo. */
  complete(id: string, payload: unknown) {
    return this.enqueue(async () => {
      const entry = this.running.get(id)
      if (!entry) throw new Error('Operation journal entry was not found.')
      this.running.delete(id)
      this.unsaved.set(id, { ...entry, payload: { state: 'complete', data: payload } })
      await this.read().then((file) => this.write(file, id)).catch(() => undefined)
    })
  }

  fail(id: string) {
    return this.enqueue(async () => {
      this.running.delete(id)
      this.unsaved.delete(id)
      this.failed.add(id)
      await this.write(await this.read())
    })
  }

  latest(sessionId: string, kind?: OperationJournalEntry['kind']) {
    return this.enqueue(async () => {
      const find = (entries: OperationJournalEntry[]) => [...entries].reverse().find((entry) =>
        entry.sessionId === sessionId &&
        (!kind || entry.kind === kind) &&
        isFinished(entry)
      ) ?? null
      try {
        return find((await this.read()).entries)
      } catch (error) {
        // These are newer than everything in the file.
        const entry = find([...this.unsaved.values()])
        if (entry) return entry
        throw error
      }
    })
  }

  remove(id: string) {
    return this.enqueue(async () => {
      if (this.unsaved.delete(id)) {
        // The file could not take this entry, so it may not work now either.
        this.failed.add(id)
        await this.read().then((file) => this.write(file)).catch(() => undefined)
        return
      }
      const file = await this.read()
      file.entries = file.entries.filter((entry) => entry.id !== id)
      await this.write(file)
    })
  }

  private enqueue<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation, operation)
    this.queue = result.catch(() => undefined)
    return result
  }

  private async read(): Promise<JournalFile> {
    const entries = (await this.readFile()).entries.filter((entry) => !this.failed.has(entry.id))
    const known = new Set(entries.map((entry) => entry.id))
    return {
      schemaVersion: 1,
      entries: [
        ...entries.map((entry) => this.unsaved.get(entry.id) ?? entry),
        ...[...this.unsaved.values()].filter((entry) => !known.has(entry.id)),
      ],
    }
  }

  private async readFile(): Promise<JournalFile> {
    if (!this.writtenInThisRun) return { schemaVersion: 1, entries: [] }
    try {
      const value = JSON.parse(await readFile(this.path, 'utf8')) as JournalFile
      if (value.schemaVersion !== 1 || !Array.isArray(value.entries)) throw new Error('Operation journal is corrupt.')
      return value
    } catch (error) {
      if (isNotFound(error)) return { schemaVersion: 1, entries: [] }
      throw error
    }
  }

  /** Only a newly finished entry pushes out old ones, so an operation that fails costs no undo. */
  private async write(file: JournalFile, finishedId?: string) {
    const entries = file.entries.map((entry) => JSON.stringify(entry))
    const kept = finishedId ? withinLimits(file.entries, entries, finishedId) : entries
    const json = `{"schemaVersion":1,"entries":[${kept.join(',')}]}`
    await mkdir(dirname(this.path), { recursive: true })
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    try {
      await writeFile(temp, json, { flag: 'wx' })
      await replaceFile(temp, this.path)
      this.writtenInThisRun = true
      this.unsaved.clear()
      this.failed.clear()
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }
}

function assertFits(entry: OperationJournalEntry) {
  let bytes = Infinity
  try {
    bytes = Buffer.byteLength(JSON.stringify(entry))
  } catch (error) {
    // The text is longer than a string can be.
    if (!(error instanceof RangeError)) throw error
  }
  if (bytes > MAX_BYTES) {
    throw new Error('Nothing was changed. Undo can keep up to 128 MB, and this change needs more. Change fewer or smaller files at once.')
  }
}

/** Drops the oldest finished entries, but never the new one: its file is already changed. */
function withinLimits(entries: OperationJournalEntry[], serialized: string[], newId: string) {
  const sizes = serialized.map((entry) => Buffer.byteLength(entry))
  let bytes = sizes.reduce((sum, size) => sum + size, 0)
  let count = entries.length
  return serialized.filter((_, index) => {
    const entry = entries[index]!
    if ((count <= MAX_ENTRIES && bytes <= MAX_BYTES) || entry.id === newId || !isFinished(entry)) return true
    bytes -= sizes[index]!
    count -= 1
    return false
  })
}

function isFinished(entry: OperationJournalEntry) {
  return typeof entry.payload === 'object' && entry.payload !== null &&
    'state' in entry.payload && entry.payload.state === 'complete'
}

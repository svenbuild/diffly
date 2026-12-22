import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompareWorkerRequest } from './directory-compare-worker'
import { runDirectoryCompare } from './directory-compare-runner'
import {
  compareDirectoryEntry,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'

const OPTIONS = { ignoreWhitespace: false, ignoreCase: false, includeUnchanged: true }
const TASK_COUNT = 400

describe('runDirectoryCompare', () => {
  let root: string
  let tasks: DirectoryEntryTask[]
  let expected: CachedDirectoryEntry[]

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-compare-runner-'))
    await writeFile(join(root, 'a.txt'), 'a')
    await writeFile(join(root, 'b.txt'), 'b')
    tasks = Array.from({ length: TASK_COUNT }, (_, index) => ({
      relativePath: `file-${index}`,
      leftPath: join(root, 'a.txt'),
      rightPath: join(root, index % 3 === 0 ? 'b.txt' : 'a.txt'),
      cached: undefined,
    }))
    expected = tasks.map((task) => compareDirectoryEntry(task, OPTIONS))
  })

  afterEach(() => rm(root, { recursive: true, force: true }))

  it('reports every entry in order, whichever worker finishes first', async () => {
    const workers: FakeWorker[] = []
    const reported = await run(() => {
      const worker = new FakeWorker({ delayMs: (workers.length * 7) % 5 })
      workers.push(worker)
      return worker
    })

    expect(reported).toEqual(expected.map((entry, index) => [index, entry]))
    expect(workers.length).toBeGreaterThan(1)
    expect(workers.every((worker) => worker.terminated)).toBe(true)
  })

  it('compares the files of a crashed worker itself', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let created = 0
    const reported = await run(() => new FakeWorker({ delayMs: 0, crash: (created += 1) === 1 }))

    expect(reported).toEqual(expected.map((entry, index) => [index, entry]))
    vi.restoreAllMocks()
  })

  it('fails the compare with the message of an unreadable file', async () => {
    tasks[200] = { ...tasks[200]!, leftPath: join(root, 'missing.txt') }

    await expect(run(() => new FakeWorker({ delayMs: 0 }))).rejects.toThrow(/ENOENT.*missing\.txt/)
    await expect(run(null)).rejects.toThrow(/ENOENT.*missing\.txt/)
  })

  it.each([true, false])('hands over the bytes of changed files while there is room (workers: %s)', async (inWorkers) => {
    const kept: ComparedContents[] = []
    let room = true
    const createWorker = inWorkers ? () => new FakeWorker({ delayMs: 0 }) as unknown as Worker : null
    const store = {
      hasRoomFor: () => room,
      keep: (item: ComparedContents) => { kept.push(item) },
    }
    const compare = () => runDirectoryCompare({
      tasks, options: OPTIONS, onEntry: () => undefined, isCancelled: () => false, contentsStore: store,
    }, createWorker)

    await compare()
    expect(kept).toHaveLength(2 * Math.ceil(TASK_COUNT / 3))
    expect(new Set(kept.map((item) => Buffer.from(item.bytes).toString()))).toEqual(new Set(['a', 'b']))

    kept.length = 0
    room = false
    await compare()
    expect(kept).toEqual([])
  })

  it('stops reporting once the compare is cancelled', async () => {
    let cancelled = false
    const reported: number[] = []
    await runDirectoryCompare({
      tasks,
      options: OPTIONS,
      onEntry: (index) => { reported.push(index); cancelled = true },
      isCancelled: () => cancelled,
    }, () => new FakeWorker({ delayMs: 0 }) as unknown as Worker)

    expect(reported.length).toBeLessThan(TASK_COUNT)
  })

  async function run(createWorker: (() => FakeWorker) | null) {
    const reported: Array<[number, CachedDirectoryEntry]> = []
    await runDirectoryCompare({
      tasks,
      options: OPTIONS,
      onEntry: (index, entry) => reported.push([index, entry]),
      isCancelled: () => false,
    }, createWorker as (() => Worker) | null)
    return reported
  }
})

class FakeWorker extends EventEmitter {
  terminated = false
  private readonly behavior: { delayMs: number; crash?: boolean }

  constructor(behavior: { delayMs: number; crash?: boolean }) {
    super()
    this.behavior = behavior
  }

  postMessage({ tasks, options, keepContents }: CompareWorkerRequest) {
    setTimeout(() => {
      if (this.behavior.crash) {
        this.emit('error', new Error('crashed'))
        return
      }
      try {
        const contents: ComparedContents[] = []
        const keep = keepContents ? (item: ComparedContents) => contents.push(item) : null
        this.emit('message', { entries: tasks.map((task) => compareDirectoryEntry(task, options, keep)), contents })
      } catch (error) {
        this.emit('message', { error: (error as Error).message })
      }
    }, this.behavior.delayMs)
  }

  terminate() {
    this.terminated = true
    return Promise.resolve(0)
  }
}

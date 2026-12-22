import { EventEmitter } from 'node:events'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCompareBatch, type CompareWorkerRequest } from './directory-compare-worker'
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

  it('reports every entry once and the first batch first, whichever worker finishes first', async () => {
    const workers: FakeWorker[] = []
    const reported = await run(() => {
      const worker = new FakeWorker({ delayMs: workers.length === 0 ? 20 : (workers.length * 7) % 5 })
      workers.push(worker)
      return worker
    })

    expect(reported[0]![0]).toBe(0)
    expect(sortByIndex(reported)).toEqual(expected.map((entry, index) => [index, entry]))
    expect(workers.length).toBeGreaterThan(1)
    expect(workers.every((worker) => worker.terminated)).toBe(true)
  })

  it('compares the files of a crashed worker itself', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let created = 0
    const reported = await run(() => new FakeWorker({ delayMs: 0, crash: (created += 1) === 1 }))

    expect(sortByIndex(reported)).toEqual(expected.map((entry, index) => [index, entry]))
    vi.restoreAllMocks()
  })

  it('uses a worker even for a single pair of files', async () => {
    tasks = tasks.slice(0, 1)
    const workers: FakeWorker[] = []
    const reported = await run(() => {
      workers.push(new FakeWorker({ delayMs: 0 }))
      return workers[0]!
    })

    expect(reported).toEqual([[0, expected[0]]])
    expect(workers).toHaveLength(1)
  })

  it('shows the other results while one worker is stuck in the first batch', async () => {
    let created = 0
    let finishFirst: () => void = () => undefined
    const reported = new Set<number>()
    const compare = runDirectoryCompare({
      tasks, options: OPTIONS, isCancelled: () => false, onEntry: (index) => { reported.add(index) },
    }, () => {
      created += 1
      return new FakeWorker(created === 1
        ? { delayMs: 0, until: new Promise<void>((resolve) => { finishFirst = resolve }) }
        : { delayMs: 0 }) as unknown as Worker
    })

    await vi.waitFor(() => expect(reported.size).toBe(TASK_COUNT - 32), { timeout: 5_000 })
    finishFirst()
    await compare
    expect(reported.size).toBe(TASK_COUNT)
  })

  it('lets other work run while it compares a large file without a worker', async () => {
    const size = 48 * 1024 * 1024
    for (const name of ['large-left.bin', 'large-right.bin']) {
      const handle = await open(join(root, name), 'w')
      await handle.truncate(size)
      await handle.close()
    }
    tasks = [{
      relativePath: 'large.bin',
      leftPath: join(root, 'large-left.bin'),
      rightPath: join(root, 'large-right.bin'),
      cached: undefined,
    }]
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 1)
    const reported = await run(null)
    clearInterval(timer)

    expect(reported[0]![1].result?.status).toBe('unchanged')
    expect(ticks).toBeGreaterThan(1)
  })

  it('fails the compare with the message of an unreadable file', async () => {
    tasks[200] = { ...tasks[200]!, leftPath: join(root, 'missing.txt') }

    await expect(run(() => new FakeWorker({ delayMs: 0 }))).rejects.toThrow(/ENOENT.*missing\.txt/)
    await expect(run(null)).rejects.toThrow(/ENOENT.*missing\.txt/)
  })

  it.each([true, false])('hands over the bytes of changed files while there is room (workers: %s)', async (inWorkers) => {
    // Files only count as settled a while after their last write.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 })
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
    vi.useRealTimers()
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

function sortByIndex(reported: Array<[number, CachedDirectoryEntry]>) {
  return [...reported].sort(([left], [right]) => left - right)
}

interface FakeBehavior {
  delayMs: number
  crash?: boolean
  until?: Promise<void>
}

class FakeWorker extends EventEmitter {
  terminated = false
  private readonly behavior: FakeBehavior

  constructor(behavior: FakeBehavior) {
    super()
    this.behavior = behavior
  }

  postMessage(request: CompareWorkerRequest) {
    setTimeout(async () => {
      await this.behavior.until
      if (this.behavior.crash) {
        this.emit('error', new Error('crashed'))
        return
      }
      runCompareBatch(request, (response) => this.emit('message', response))
    }, this.behavior.delayMs)
  }

  terminate() {
    this.terminated = true
    return Promise.resolve(0)
  }
}

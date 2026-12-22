import { EventEmitter } from 'node:events'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCompareBatch, type CompareWorkerRequest, type CompareWorkerResponse } from './directory-compare-worker'
import { CompareWorkerPool, runDirectoryCompare } from './directory-compare-runner'
import {
  compareDirectoryEntry,
  compareDirectoryEntrySteps,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'

// The number of workers must not depend on the machine that runs the tests.
vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  availableParallelism: () => 8,
}))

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

  it('reports every entry once and the first changed file before any other', async () => {
    // Changed files start at index 90, in a batch that comes back late.
    tasks = tasks.map((task, index) => ({ ...task, rightPath: join(root, index >= 90 && index % 3 === 0 ? 'b.txt' : 'a.txt') }))
    expected = tasks.map((task) => compareDirectoryEntry(task, { ...OPTIONS, includeUnchanged: false }))
    const options = { ...OPTIONS, includeUnchanged: false }
    const workers: FakeWorker[] = []
    const reported = await run(() => {
      const worker = new FakeWorker({ delayMs: workers.length === 0 ? 20 : (workers.length * 7) % 5 })
      workers.push(worker)
      return worker
    }, options)

    expect(reported.find(([, entry]) => entry.result)![0]).toBe(90)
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

  it('keeps the other results when one file cannot be read', async () => {
    tasks = tasks.slice(0, 40)
    tasks[7] = { ...tasks[7]!, leftPath: root }
    const reported: number[] = []
    await expect(runDirectoryCompare({
      tasks, options: OPTIONS, isCancelled: () => false, onEntry: (index) => reported.push(index),
    }, poolOf(() => new FakeWorker({ delayMs: 1 })))).rejects.toThrow(/EISDIR|EPERM/)

    expect(reported).not.toContain(7)
    expect(reported).toEqual(expect.arrayContaining([5, 6, 8, 9]))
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
    }, poolOf(() => {
      created += 1
      return new FakeWorker(created === 1
        ? { delayMs: 0, until: new Promise<void>((resolve) => { finishFirst = resolve }) }
        : { delayMs: 0 })
    }))

    await vi.waitFor(() => expect(reported.size).toBeGreaterThan(TASK_COUNT - 64), { timeout: 5_000 })
    expect(reported.has(0)).toBe(false)
    finishFirst()
    await compare
    expect(reported.size).toBe(TASK_COUNT)
  })

  it('pauses between the chunks of a large file and reports the files before it', async () => {
    const size = 3 * 1024 * 1024
    for (const name of ['large-left.bin', 'large-right.bin']) {
      const handle = await open(join(root, name), 'w')
      await handle.truncate(size)
      await handle.close()
    }
    const large: DirectoryEntryTask = {
      relativePath: 'large.bin',
      leftPath: join(root, 'large-left.bin'),
      rightPath: join(root, 'large-right.bin'),
      cached: undefined,
    }
    expect([...compareDirectoryEntrySteps(large, OPTIONS)].length).toBeGreaterThanOrEqual(3)

    // Every look at the clock is 30 ms later, so each pause is due for a report.
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => { now += 30; return now })
    const responses: CompareWorkerResponse[] = []
    runCompareBatch(
      { start: 5, tasks: [tasks[1]!, large], options: OPTIONS, keepContents: false },
      (response) => responses.push(response),
    )
    vi.restoreAllMocks()

    expect(responses[0]).toMatchObject({ start: 5, entries: [{ result: { relativePath: 'file-1' } }], batchDone: false })
    expect(responses.at(-1)?.batchDone).toBe(true)
    expect(responses.flatMap((response) => response.entries.map((entry) => entry?.result?.status)))
      .toEqual(['unchanged', 'unchanged'])
  })

  it('fails the compare with the message of an unreadable file', async () => {
    tasks[200] = { ...tasks[200]!, leftPath: root }

    await expect(run(() => new FakeWorker({ delayMs: 0 }))).rejects.toThrow(/EISDIR|EPERM/)
    await expect(run(null)).rejects.toThrow(/EISDIR|EPERM/)
  })

  it.each([true, false])('treats a file that vanished meanwhile as missing (workers: %s)', async (inWorkers) => {
    const gone = join(root, 'missing.txt')
    tasks[7] = { ...tasks[7]!, rightPath: gone }
    tasks[8] = { ...tasks[8]!, leftPath: gone }
    tasks[9] = { ...tasks[9]!, leftPath: gone, rightPath: gone }
    tasks[10] = { ...tasks[10]!, leftPath: gone, rightPath: null }

    const reported = sortByIndex(await run(inWorkers ? () => new FakeWorker({ delayMs: 0 }) : null))

    expect(reported).toHaveLength(tasks.length)
    expect(reported.slice(7, 11).map(([, entry]) => entry.result && [entry.result.status, entry.result.leftPath, entry.result.rightPath]))
      .toEqual([
        ['leftOnly', tasks[7]!.leftPath, null],
        ['rightOnly', null, tasks[8]!.rightPath],
        null,
        null,
      ])
  })

  it.each([true, false])('hands over the bytes of changed files while there is room (workers: %s)', async (inWorkers) => {
    // Files only count as settled a while after their last write.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5_000 })
    const kept: ComparedContents[] = []
    let room = true
    const workerPool = inWorkers ? poolOf(() => new FakeWorker({ delayMs: 0 })) : null
    const store = {
      hasRoomFor: () => room,
      keep: (item: ComparedContents) => { kept.push(item) },
    }
    const compare = () => runDirectoryCompare({
      tasks, options: OPTIONS, onEntry: () => undefined, isCancelled: () => false, contentsStore: store,
    }, workerPool)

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
    }, poolOf(() => new FakeWorker({ delayMs: 0 })))

    expect(reported.length).toBeLessThan(TASK_COUNT)
  })

  it('shares a few workers between many compares at the same time', async () => {
    const workers: FakeWorker[] = []
    const pool = poolOf(() => {
      // Losing one worker must not block the compares that wait for it.
      workers.push(new FakeWorker({ delayMs: 1, crash: workers.length === 1 }))
      return workers.at(-1)!
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reported = Array.from({ length: 60 }, () => new Map<number, CachedDirectoryEntry>())
    let cancelled = false
    await Promise.all(reported.map((entries, compare) => runDirectoryCompare({
      tasks: tasks.slice(0, 20),
      options: OPTIONS,
      onEntry: (index, entry) => {
        entries.set(index, entry)
        if (compare === 30) cancelled = true
      },
      isCancelled: () => compare === 30 && cancelled,
    }, pool)))
    vi.restoreAllMocks()

    reported.filter((_, compare) => compare !== 30).forEach((entries) => {
      expect(sortByIndex([...entries]).map(([, entry]) => entry)).toEqual(expected.slice(0, 20))
    })
    // Replacements for the crashed and the cancelled worker come on top.
    expect(workers.length).toBeLessThanOrEqual(8 + 3)
    expect(workers.every((worker) => worker.terminated)).toBe(true)
  })

  it('does not start a full set of workers for a few small compares', async () => {
    const workers: FakeWorker[] = []
    const pool = poolOf(() => {
      workers.push(new FakeWorker({ delayMs: 1 }))
      return workers.at(-1)!
    })
    let reported = 0
    await Promise.all(Array.from({ length: 5 }, () => runDirectoryCompare({
      tasks: tasks.slice(0, 20), options: OPTIONS, isCancelled: () => false, onEntry: () => { reported += 1 },
    }, pool)))

    expect(reported).toBe(100)
    expect(workers.length).toBeLessThanOrEqual(6)
  })

  it('does not wait for the huge files of a cancelled or another open compare', async () => {
    const never = new Promise<void>(() => undefined)
    const workers: FakeWorker[] = []
    const pool = poolOf(() => {
      workers.push(new FakeWorker({ delayMs: 0, until: workers.length < 2 ? never : undefined }))
      return workers.at(-1)!
    })
    let cancelled = false
    const compare = (isCancelled: () => boolean) => {
      const entries: number[] = []
      return runDirectoryCompare({
        tasks: tasks.slice(0, 20), options: OPTIONS, isCancelled, onEntry: (index) => entries.push(index),
      }, pool).then(() => entries.length)
    }

    const stuck = compare(() => cancelled)
    // The first two workers never answer. The second compare gets one of its own.
    expect(await compare(() => false)).toBe(20)
    expect(workers).toHaveLength(3)

    cancelled = true
    const afterCancel = compare(() => false)
    expect(await stuck).toBe(0)
    expect(await afterCancel).toBe(20)
    expect(workers.every((worker) => worker.terminated)).toBe(true)
  })

  it('compares without workers when none can start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reported = await run(() => { throw new Error('no threads left') })
    vi.restoreAllMocks()

    expect(sortByIndex(reported)).toEqual(expected.map((entry, index) => [index, entry]))
  })

  async function run(createWorker: (() => FakeWorker) | null, options = OPTIONS) {
    const reported: Array<[number, CachedDirectoryEntry]> = []
    await runDirectoryCompare({
      tasks,
      options,
      onEntry: (index, entry) => reported.push([index, entry]),
      isCancelled: () => false,
    }, createWorker && poolOf(createWorker))
    return reported
  }
})

function poolOf(createWorker: () => FakeWorker) {
  return new CompareWorkerPool(createWorker as unknown as () => Worker)
}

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

import { availableParallelism } from 'node:os'
import type { Worker } from 'node:worker_threads'
import type { CompareOptions } from '../../../src/lib/types'
import {
  HEAD_BYTES,
  compareDirectoryEntrySteps,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'
import type { CompareWorkerRequest, CompareWorkerResponse } from './directory-compare-worker'

// More threads are a little faster, but every one keeps about 10 MB of the process.
const MAX_WORKERS = 8
const TASKS_PER_WORKER = 64
const MAX_BATCH_SIZE = 32
const IN_PROCESS_SLICE_MS = 8
// A worker is silent while it reads a huge file, so a cancel is looked up.
const CANCEL_CHECK_MS = 50
// The most that the changed files of one batch can add to the contents store.
const BATCH_CONTENT_BYTES = MAX_BATCH_SIZE * 2 * HEAD_BYTES
// How long results wait for one slow file before them, see createOrderedStart.
const ORDERED_START_STALL_MS = 200

export type CompareWorkerFactory = () => Worker

function workersFor(taskCount: number) {
  const wanted = Math.min(MAX_WORKERS, availableParallelism(), Math.ceil(taskCount / TASKS_PER_WORKER))
  // A second worker compares the small files while the first reads a huge one.
  return Math.max(Math.min(2, taskCount), wanted)
}

/** Shares a few threads between all compares that run at the same time. */
export class CompareWorkerPool {
  private readonly createWorker: CompareWorkerFactory
  private readonly idle: Worker[] = []
  // Receives a free worker, or null for the permission to create one.
  private readonly waiting: Array<(worker: Worker | null) => void> = []
  private workerCount = 0
  private openTasks = 0
  private openCompares = 0

  constructor(createWorker: CompareWorkerFactory) {
    this.createWorker = createWorker
  }

  open(taskCount: number) {
    this.openCompares += 1
    this.openTasks += taskCount
  }

  /** The last compare ends all workers, so that they do not keep memory. */
  close(taskCount: number) {
    this.openCompares -= 1
    this.openTasks -= taskCount
    if (this.openCompares === 0) {
      this.idle.splice(0).forEach((worker) => this.discard(worker))
    }
  }

  /** Null when no worker could start. */
  async take() {
    const idle = this.idle.pop()
    if (idle) {
      return idle
    }
    if (this.workerCount < this.limit()) {
      this.workerCount += 1
    } else {
      const worker = await new Promise<Worker | null>((resolve) => { this.waiting.push(resolve) })
      if (worker) {
        return worker
      }
    }
    try {
      const worker = this.createWorker()
      // compareBatch reports errors. This only keeps a late one from going unhandled.
      worker.on('error', () => undefined)
      worker.once('exit', () => this.forgetIdle(worker))
      return worker
    } catch (error) {
      console.error('Folder compare worker did not start, comparing without it', error)
      this.releaseSlot()
      return null
    }
  }

  giveBack(worker: Worker) {
    const next = this.waiting.shift()
    if (next) {
      next(worker)
    } else {
      this.idle.push(worker)
    }
  }

  /** For a worker that crashed or still works for a cancelled compare. */
  discard(worker: Worker) {
    void worker.terminate()
    this.releaseSlot()
  }

  /** One more than the open compares, so that huge files of one do not hold up another. */
  private limit() {
    const spare = Math.min(MAX_WORKERS, Math.max(2, availableParallelism()), this.openCompares + 1)
    return Math.max(workersFor(this.openTasks), spare)
  }

  private forgetIdle(worker: Worker) {
    const index = this.idle.indexOf(worker)
    if (index >= 0) {
      this.idle.splice(index, 1)
      this.releaseSlot()
    }
  }

  private releaseSlot() {
    const next = this.waiting.shift()
    if (next) {
      next(null)
    } else {
      this.workerCount -= 1
    }
  }
}

/** Takes the bytes of changed text files while it has room for them. */
export interface ContentsStore {
  hasRoomFor(byteLength: number): boolean
  keep(contents: ComparedContents): void
}

interface CompareRun {
  tasks: DirectoryEntryTask[]
  options: CompareOptions
  /** Called once per task, in any order. */
  onEntry: (index: number, entry: CachedDirectoryEntry) => void
  isCancelled: () => boolean
  contentsStore?: ContentsStore
}

export async function runDirectoryCompare(run: CompareRun, workerPool: CompareWorkerPool | null) {
  const reported = new Uint8Array(run.tasks.length)
  const trackedRun: CompareRun = {
    ...run,
    onEntry(index, entry) {
      reported[index] = 1
      run.onEntry(index, entry)
    },
  }
  if (workerPool && run.tasks.length > 0) {
    await compareInWorkers(trackedRun, workerPool)
  }
  // Everything without workers, and whatever a crashed worker left behind.
  await compareInProcess(trackedRun, reported)
}

async function compareInWorkers(run: CompareRun, workerPool: CompareWorkerPool) {
  const { tasks } = run
  const workerCount = workersFor(tasks.length)
  const batchSize = Math.min(MAX_BATCH_SIZE, Math.ceil(tasks.length / (workerCount * 4)))
  let firstError: string | null = null
  let nextStart = 0
  const takeBatch = (): Batch | null => {
    if (nextStart >= tasks.length || firstError !== null || run.isCancelled()) {
      return null
    }
    const start = nextStart
    nextStart += batchSize
    return { start, tasks: tasks.slice(start, nextStart) }
  }

  const output = createOrderedStart(run.onEntry)
  const onResponse = (response: CompareWorkerResponse) => {
    firstError ??= response.error
    response.entries.forEach((entry, offset) => output.add(response.start + offset, entry))
  }
  // Takes a worker per batch, so that compares at the same time take turns.
  const compareBatches = async () => {
    for (let batch = takeBatch(); batch; batch = takeBatch()) {
      const worker = await workerPool.take()
      if (!worker) {
        return
      }
      if (run.isCancelled()) {
        workerPool.giveBack(worker)
        return
      }
      if (!await compareBatch(run, worker, batch, onResponse)) {
        workerPool.discard(worker)
        return
      }
      workerPool.giveBack(worker)
    }
  }
  workerPool.open(tasks.length)
  try {
    await Promise.all(Array.from({ length: workerCount }, compareBatches))
  } finally {
    output.finish(run.isCancelled())
    workerPool.close(tasks.length)
  }
  // Batches that were already running are complete, so their results show up
  // next to the error.
  if (firstError !== null && !run.isCancelled()) {
    throw new Error(firstError)
  }
}

/**
 * Passes entries on in task order until the first file with a result is out,
 * because that one is shown first. After that, or when a single slow file holds
 * up the others, entries go out as they come.
 */
function createOrderedStart(onEntry: CompareRun['onEntry']) {
  let waiting: Map<number, CachedDirectoryEntry | null> | null = new Map()
  let nextIndex = 0
  let finished = false
  let stallTimer: NodeJS.Timeout | undefined

  function pass(index: number, entry: CachedDirectoryEntry | null) {
    if (entry) {
      onEntry(index, entry)
    }
  }

  function release() {
    clearTimeout(stallTimer)
    const entries = Array.from(waiting ?? []).sort(([left], [right]) => left - right)
    waiting = null
    entries.forEach(([index, entry]) => pass(index, entry))
  }

  return {
    add(index: number, entry: CachedDirectoryEntry | null) {
      // A crashed worker can still deliver messages. Its files are compared again.
      if (finished) {
        return
      }
      if (!waiting) {
        pass(index, entry)
        return
      }
      waiting.set(index, entry)
      stallTimer ??= setTimeout(release, ORDERED_START_STALL_MS)
      if (index !== nextIndex) {
        return
      }
      for (let next = waiting.get(nextIndex); next !== undefined; next = waiting.get(nextIndex)) {
        waiting.delete(nextIndex)
        nextIndex += 1
        pass(nextIndex - 1, next)
        if (next?.result) {
          release()
          return
        }
      }
      clearTimeout(stallTimer)
      stallTimer = waiting.size > 0 ? setTimeout(release, ORDERED_START_STALL_MS) : undefined
    },
    /** Hands out what is still waiting, or drops it. */
    finish(discard: boolean) {
      if (discard) {
        waiting = null
      }
      release()
      finished = true
    },
  }
}

interface Batch {
  start: number
  tasks: DirectoryEntryTask[]
}

/** Resolves with false when the worker crashed or still works for a cancelled compare. */
function compareBatch(
  { options, isCancelled, contentsStore }: CompareRun,
  worker: Worker,
  batch: Batch,
  onResponse: (response: CompareWorkerResponse) => void,
) {
  return new Promise<boolean>((resolve) => {
    const cancelCheck = setInterval(() => {
      if (isCancelled()) {
        finish(false)
      }
    }, CANCEL_CHECK_MS)
    const finish = (reusable: boolean) => {
      clearInterval(cancelCheck)
      worker.off('message', handleMessage)
      worker.off('error', handleError)
      worker.off('exit', handleExit)
      resolve(reusable)
    }
    const handleMessage = (response: CompareWorkerResponse) => {
      if (isCancelled()) {
        finish(false)
        return
      }
      response.contents.forEach((item) => contentsStore?.keep(item))
      onResponse(response)
      if (response.batchDone) {
        finish(true)
      }
    }
    const handleError = (error: unknown) => {
      console.error('Folder compare worker failed, comparing without it', error)
      finish(false)
    }
    const handleExit = () => finish(false)
    worker.on('message', handleMessage)
    worker.on('error', handleError)
    worker.on('exit', handleExit)
    const request: CompareWorkerRequest = {
      ...batch,
      options,
      keepContents: contentsStore?.hasRoomFor(BATCH_CONTENT_BYTES) ?? false,
    }
    worker.postMessage(request)
  })
}

async function compareInProcess(run: CompareRun, reported: Uint8Array) {
  const { tasks, options, onEntry, isCancelled, contentsStore } = run
  let sliceStart = performance.now()
  for (const [index, task] of tasks.entries()) {
    if (reported[index]) {
      continue
    }
    const keep = contentsStore?.hasRoomFor(2 * HEAD_BYTES)
      ? (item: ComparedContents) => contentsStore.keep(item)
      : null
    const steps = compareDirectoryEntrySteps(task, options, keep)
    let step = steps.next()
    while (true) {
      if (performance.now() - sliceStart > IN_PROCESS_SLICE_MS) {
        await new Promise((resolve) => setImmediate(resolve))
        sliceStart = performance.now()
      }
      if (isCancelled()) {
        steps.return(undefined as never)
        return
      }
      if (step.done) {
        break
      }
      step = steps.next()
    }
    onEntry(index, step.value)
  }
}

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
// The most that the changed files of one batch can add to the contents store.
const BATCH_CONTENT_BYTES = MAX_BATCH_SIZE * 2 * HEAD_BYTES
// How long results wait for one slow file before them, see createOrderedStart.
const ORDERED_START_STALL_MS = 200

export type CompareWorkerFactory = () => Worker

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

export async function runDirectoryCompare(run: CompareRun, createWorker: CompareWorkerFactory | null) {
  const reported = new Uint8Array(run.tasks.length)
  const trackedRun: CompareRun = {
    ...run,
    onEntry(index, entry) {
      reported[index] = 1
      run.onEntry(index, entry)
    },
  }
  if (createWorker && run.tasks.length > 0) {
    await compareInWorkers(trackedRun, createWorker)
  }
  // Everything without a worker factory, and whatever a crashed worker left behind.
  await compareInProcess(trackedRun, reported)
}

async function compareInWorkers(run: CompareRun, createWorker: CompareWorkerFactory) {
  const { tasks } = run
  const workerCount = Math.min(
    MAX_WORKERS,
    // A second worker compares the small files while the first reads a huge one.
    Math.max(Math.min(2, tasks.length), Math.min(availableParallelism(), Math.ceil(tasks.length / TASKS_PER_WORKER))),
  )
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
  const workers: Worker[] = []
  try {
    for (let index = 0; index < workerCount; index += 1) {
      workers.push(createWorker())
    }
    await Promise.all(workers.map((worker) => compareInWorker(run, worker, takeBatch, (response) => {
      firstError ??= response.error
      response.entries.forEach((entry, offset) => output.add(response.start + offset, entry))
    })))
  } finally {
    output.finish(run.isCancelled())
    for (const worker of workers) {
      void worker.terminate()
    }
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

/** Resolves when no batch is left, the compare was cancelled, or the worker crashed. */
function compareInWorker(
  { options, isCancelled, contentsStore }: CompareRun,
  worker: Worker,
  takeBatch: () => Batch | null,
  onResponse: (response: CompareWorkerResponse) => void,
) {
  return new Promise<void>((resolve) => {
    const next = () => {
      const batch = takeBatch()
      if (!batch) {
        resolve()
        return
      }
      const request: CompareWorkerRequest = {
        ...batch,
        options,
        keepContents: contentsStore?.hasRoomFor(BATCH_CONTENT_BYTES) ?? false,
      }
      worker.postMessage(request)
    }
    worker.on('message', (response: CompareWorkerResponse) => {
      if (isCancelled()) {
        resolve()
        return
      }
      response.contents.forEach((item) => contentsStore?.keep(item))
      onResponse(response)
      if (response.batchDone) {
        next()
      }
    })
    worker.once('error', (error) => {
      console.error('Folder compare worker failed, comparing without it', error)
      resolve()
    })
    worker.once('exit', () => resolve())
    next()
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

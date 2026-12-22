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

const MAX_WORKERS = 16
const TASKS_PER_WORKER = 64
const BATCH_SIZE = 32
const IN_PROCESS_SLICE_MS = 8
// The most that the changed files of one batch can add to the contents store.
const BATCH_CONTENT_BYTES = BATCH_SIZE * 2 * HEAD_BYTES
// Results of later files wait this long for the first batch, because the first
// result decides which file is shown first.
const FIRST_BATCH_WAIT_MS = 200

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
  const workerCount = Math.min(MAX_WORKERS, availableParallelism(), Math.ceil(run.tasks.length / TASKS_PER_WORKER))
  let nextStart = 0
  const takeBatch = () => {
    const start = nextStart
    nextStart += BATCH_SIZE
    return start
  }

  let heldResponses: BatchResponse[] | null = []
  const report = ({ start, entries }: BatchResponse) => {
    entries.forEach((entry, offset) => run.onEntry(start + offset, entry))
  }
  const releaseHeldResponses = () => {
    const held = heldResponses ?? []
    heldResponses = null
    held.sort((left, right) => left.start - right.start).forEach(report)
  }
  const waitTimer = setTimeout(releaseHeldResponses, FIRST_BATCH_WAIT_MS)

  const workers: Worker[] = []
  try {
    for (let index = 0; index < workerCount; index += 1) {
      workers.push(createWorker())
    }
    await Promise.all(workers.map((worker) => compareInWorker(run, worker, takeBatch, (response) => {
      if (!heldResponses) {
        report(response)
        return
      }
      heldResponses.push(response)
      if (response.start === 0) {
        releaseHeldResponses()
      }
    })))
  } finally {
    clearTimeout(waitTimer)
    if (!run.isCancelled()) {
      releaseHeldResponses()
    }
    for (const worker of workers) {
      void worker.terminate()
    }
  }
}

type BatchResponse = Exclude<CompareWorkerResponse, { error: string }>

/** Resolves when no work is left, the compare was cancelled, or the worker crashed. */
function compareInWorker(
  { tasks, options, isCancelled, contentsStore }: CompareRun,
  worker: Worker,
  takeBatch: () => number,
  onResponse: (response: BatchResponse) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const next = () => {
      const start = takeBatch()
      if (start >= tasks.length || isCancelled()) {
        resolve()
        return
      }
      const request: CompareWorkerRequest = {
        start,
        tasks: tasks.slice(start, start + BATCH_SIZE),
        options,
        keepContents: contentsStore?.hasRoomFor(BATCH_CONTENT_BYTES) ?? false,
      }
      worker.postMessage(request)
    }
    worker.on('message', (response: CompareWorkerResponse) => {
      if (isCancelled()) {
        resolve()
      } else if ('error' in response) {
        reject(new Error(response.error))
      } else {
        response.contents.forEach((item) => contentsStore?.keep(item))
        onResponse(response)
        if (response.batchDone) {
          next()
        }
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

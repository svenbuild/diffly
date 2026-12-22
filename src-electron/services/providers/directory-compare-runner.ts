import { availableParallelism } from 'node:os'
import type { Worker } from 'node:worker_threads'
import type { CompareOptions } from '../../../src/lib/types'
import {
  HEAD_BYTES,
  compareDirectoryEntry,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'
import type { CompareWorkerRequest, CompareWorkerResponse } from './directory-compare-worker'

const MAX_WORKERS = 8
// Below this many files per thread, starting threads costs more than it saves.
const MIN_TASKS_PER_WORKER = 64
const BATCH_SIZE = 32
const IN_PROCESS_SLICE_MS = 8
// The most that the changed files of one batch can add to the contents store.
const BATCH_CONTENT_BYTES = BATCH_SIZE * 2 * HEAD_BYTES

export type CompareWorkerFactory = () => Worker

/** Takes the bytes of changed text files while it has room for them. */
export interface ContentsStore {
  hasRoomFor(byteLength: number): boolean
  keep(contents: ComparedContents): void
}

interface CompareRun {
  tasks: DirectoryEntryTask[]
  options: CompareOptions
  /** Called once per task, in task order. */
  onEntry: (index: number, entry: CachedDirectoryEntry) => void
  isCancelled: () => boolean
  contentsStore?: ContentsStore
}

export async function runDirectoryCompare(run: CompareRun, createWorker: CompareWorkerFactory | null) {
  const { tasks, options, onEntry, isCancelled, contentsStore } = run
  const keepsContents = () => contentsStore?.hasRoomFor(BATCH_CONTENT_BYTES) ?? false
  const results: Array<CachedDirectoryEntry | undefined> = new Array(tasks.length)
  let reportedCount = 0
  const report = () => {
    for (let entry = results[reportedCount]; entry; entry = results[reportedCount]) {
      onEntry(reportedCount, entry)
      reportedCount += 1
    }
  }

  const workerCount = Math.min(
    MAX_WORKERS,
    availableParallelism(),
    Math.floor(tasks.length / MIN_TASKS_PER_WORKER),
  )
  if (createWorker && workerCount > 1) {
    let nextStart = 0
    const takeBatch = () => {
      const start = nextStart
      nextStart += BATCH_SIZE
      return start
    }
    const workers = Array.from({ length: workerCount }, createWorker)
    try {
      await Promise.all(workers.map((worker) => compareInWorker(run, worker, takeBatch, keepsContents, (start, entries, contents) => {
        contents.forEach((item) => contentsStore?.keep(item))
        entries.forEach((entry, offset) => { results[start + offset] = entry })
        report()
      })))
    } finally {
      for (const worker of workers) {
        void worker.terminate()
      }
    }
  }

  // Small folders, and whatever a crashed worker left behind.
  let sliceStart = performance.now()
  for (const [index, task] of tasks.entries()) {
    if (isCancelled()) {
      return
    }
    if (results[index]) {
      continue
    }
    results[index] = compareDirectoryEntry(task, options, keepsContents() ? (item) => contentsStore?.keep(item) : null)
    report()
    if (performance.now() - sliceStart > IN_PROCESS_SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve))
      sliceStart = performance.now()
    }
  }
}

function compareInWorker(
  { tasks, options, isCancelled }: CompareRun,
  worker: Worker,
  takeBatch: () => number,
  keepsContents: () => boolean,
  onBatch: (start: number, entries: CachedDirectoryEntry[], contents: ComparedContents[]) => void,
) {
  return new Promise<void>((resolve, reject) => {
    let start = 0
    const next = () => {
      start = takeBatch()
      if (start >= tasks.length || isCancelled()) {
        resolve()
        return
      }
      const request: CompareWorkerRequest = {
        tasks: tasks.slice(start, start + BATCH_SIZE),
        options,
        keepContents: keepsContents(),
      }
      worker.postMessage(request)
    }
    worker.on('message', (response: CompareWorkerResponse) => {
      if ('error' in response) {
        reject(new Error(response.error))
        return
      }
      if (!isCancelled()) {
        onBatch(start, response.entries, response.contents)
      }
      next()
    })
    worker.once('error', (error) => {
      console.error('Folder compare worker failed', error)
      resolve()
    })
    worker.once('exit', () => resolve())
    next()
  })
}

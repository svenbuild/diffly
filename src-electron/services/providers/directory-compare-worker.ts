import { parentPort } from 'node:worker_threads'
import type { CompareOptions } from '../../../src/lib/types'
import {
  compareDirectoryEntrySteps,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'

// A batch with slow files reports the finished ones in between.
const REPORT_INTERVAL_MS = 50

export interface CompareWorkerRequest {
  start: number
  tasks: DirectoryEntryTask[]
  options: CompareOptions
  keepContents: boolean
}

export interface CompareWorkerResponse {
  /** Index of the first task in `entries`. */
  start: number
  /** Null for a file that could not be compared; `error` then holds the first reason. */
  entries: Array<CachedDirectoryEntry | null>
  contents: ComparedContents[]
  error: string | null
  batchDone: boolean
}

export function runCompareBatch(
  { start, tasks, options, keepContents }: CompareWorkerRequest,
  respond: (response: CompareWorkerResponse) => void,
) {
  let nextStart = start
  let entries: CompareWorkerResponse['entries'] = []
  let contents: ComparedContents[] = []
  let error: string | null = null
  let reportedAt = performance.now()
  const keep = keepContents ? (item: ComparedContents) => { contents.push(item) } : null
  const report = (batchDone: boolean) => {
    respond({ start: nextStart, entries, contents, error, batchDone })
    nextStart += entries.length
    entries = []
    contents = []
    reportedAt = performance.now()
  }

  for (const task of tasks) {
    try {
      const steps = compareDirectoryEntrySteps(task, options, keep)
      let step = steps.next()
      while (!step.done) {
        if (entries.length > 0 && performance.now() - reportedAt > REPORT_INTERVAL_MS) {
          report(false)
        }
        step = steps.next()
      }
      entries.push(step.value)
    } catch (cause) {
      error ??= cause instanceof Error ? cause.message : String(cause)
      entries.push(null)
    }
    if (performance.now() - reportedAt > REPORT_INTERVAL_MS) {
      report(false)
    }
  }
  report(true)
}

parentPort?.on('message', (request: CompareWorkerRequest) => {
  runCompareBatch(request, (response) => {
    parentPort?.postMessage(response, response.contents.map((item) => item.bytes.buffer as ArrayBuffer))
  })
})

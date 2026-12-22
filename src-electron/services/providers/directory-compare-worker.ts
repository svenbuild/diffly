import { parentPort } from 'node:worker_threads'
import type { CompareOptions } from '../../../src/lib/types'
import {
  compareDirectoryEntry,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'

// A batch with slow files reports in between, so that progress stays visible.
const REPORT_INTERVAL_MS = 50

export interface CompareWorkerRequest {
  start: number
  tasks: DirectoryEntryTask[]
  options: CompareOptions
  keepContents: boolean
}

export type CompareWorkerResponse =
  | { start: number; entries: CachedDirectoryEntry[]; contents: ComparedContents[]; batchDone: boolean }
  | { error: string }

export function runCompareBatch(
  { start, tasks, options, keepContents }: CompareWorkerRequest,
  respond: (response: CompareWorkerResponse) => void,
) {
  let entries: CachedDirectoryEntry[] = []
  let contents: ComparedContents[] = []
  let reportedAt = performance.now()
  const keep = keepContents ? (item: ComparedContents) => { contents.push(item) } : null
  try {
    for (const [index, task] of tasks.entries()) {
      entries.push(compareDirectoryEntry(task, options, keep))
      const batchDone = index === tasks.length - 1
      if (batchDone || performance.now() - reportedAt > REPORT_INTERVAL_MS) {
        respond({ start: start + index + 1 - entries.length, entries, contents, batchDone })
        entries = []
        contents = []
        reportedAt = performance.now()
      }
    }
  } catch (error) {
    if (entries.length > 0) {
      respond({ start: start + tasks.length, entries: [], contents, batchDone: false })
    }
    respond({ error: error instanceof Error ? error.message : String(error) })
  }
}

parentPort?.on('message', (request: CompareWorkerRequest) => {
  runCompareBatch(request, (response) => {
    const buffers = 'contents' in response ? response.contents.map((item) => item.bytes.buffer as ArrayBuffer) : []
    parentPort?.postMessage(response, buffers)
  })
})

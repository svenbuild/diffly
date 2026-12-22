import { parentPort } from 'node:worker_threads'
import type { CompareOptions } from '../../../src/lib/types'
import {
  compareDirectoryEntry,
  type CachedDirectoryEntry,
  type ComparedContents,
  type DirectoryEntryTask,
} from './directory-entry-compare'

export interface CompareWorkerRequest {
  tasks: DirectoryEntryTask[]
  options: CompareOptions
  keepContents: boolean
}

export type CompareWorkerResponse =
  | { entries: CachedDirectoryEntry[]; contents: ComparedContents[] }
  | { error: string }

parentPort?.on('message', ({ tasks, options, keepContents }: CompareWorkerRequest) => {
  const contents: ComparedContents[] = []
  const keep = keepContents ? (item: ComparedContents) => contents.push(item) : null
  let response: CompareWorkerResponse
  try {
    response = { entries: tasks.map((task) => compareDirectoryEntry(task, options, keep)), contents }
  } catch (error) {
    response = { error: error instanceof Error ? error.message : String(error) }
  }
  parentPort?.postMessage(response, contents.map((item) => item.bytes.buffer as ArrayBuffer))
})

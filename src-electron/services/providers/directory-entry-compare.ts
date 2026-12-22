import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync, type BigIntStats } from 'node:fs'
import type { CompareOptions, DirectoryEntryResult } from '../../../src/lib/types'
import { fileContentsIdentity, isSettled } from '../file-contents-cache'
import {
  MAX_TEXT_BYTES,
  detectFileKind,
  identityEquals,
  normalizeCompareText,
  type DetectedFileKind,
  type FileIdentity,
} from '../file-diff'

// Blocking file access on purpose: this runs in compare worker threads, where
// it avoids the shared four-thread libuv pool and one promise per file call.
// The generator pauses between the chunks of a large file, so that a caller on
// the main thread can let other work run.

const KIND_SAMPLE_BYTES = 8192
export const HEAD_BYTES = 64 * 1024
const CHUNK_BYTES = 256 * 1024

export interface CachedDirectoryEntry {
  left: FileIdentity | null
  right: FileIdentity | null
  result: DirectoryEntryResult | null
}

export interface DirectoryEntryTask {
  relativePath: string
  leftPath: string | null
  rightPath: string | null
  cached: CachedDirectoryEntry | undefined
}

/** Bytes of a changed text file, for the file contents cache. */
export interface ComparedContents {
  path: string
  identity: string
  bytes: Uint8Array
}

type KeepContents = ((contents: ComparedContents) => void) | null

interface OpenFile {
  path: string
  descriptor: number
  info: BigIntStats
  identity: FileIdentity
  kind: DetectedFileKind
  head: Buffer
}

const headBuffers = [Buffer.alloc(HEAD_BYTES), Buffer.alloc(HEAD_BYTES)] as const
let chunkBuffers: readonly [Buffer, Buffer] | null = null

export function compareDirectoryEntry(
  task: DirectoryEntryTask,
  options: CompareOptions,
  keepContents: KeepContents = null,
): CachedDirectoryEntry {
  const steps = compareDirectoryEntrySteps(task, options, keepContents)
  while (true) {
    const step = steps.next()
    if (step.done) {
      return step.value
    }
  }
}

export function* compareDirectoryEntrySteps(
  task: DirectoryEntryTask,
  options: CompareOptions,
  keepContents: KeepContents = null,
): Generator<void, CachedDirectoryEntry> {
  try {
    return yield* compareListedEntry(task, options, keepContents)
  } catch (error) {
    // A file deleted since its folder was listed counts as missing on that side.
    const leftPath = task.leftPath && isMissing(task.leftPath) ? null : task.leftPath
    const rightPath = task.rightPath && isMissing(task.rightPath) ? null : task.rightPath
    if (leftPath === task.leftPath && rightPath === task.rightPath) {
      throw error
    }
    return leftPath || rightPath
      ? yield* compareDirectoryEntrySteps({ ...task, leftPath, rightPath }, options, keepContents)
      : { left: null, right: null, result: null }
  }
}

function* compareListedEntry(
  task: DirectoryEntryTask,
  options: CompareOptions,
  keepContents: KeepContents,
): Generator<void, CachedDirectoryEntry> {
  const { relativePath, leftPath, rightPath, cached } = task

  if (leftPath && rightPath && !cached) {
    return yield* compareFilePair(relativePath, leftPath, rightPath, options, keepContents)
  }

  const left = leftPath ? statIdentity(leftPath) : null
  const right = rightPath ? statIdentity(rightPath) : null
  if (cached && identityEquals(cached.left, left) && identityEquals(cached.right, right)) {
    return cached
  }
  if (leftPath && rightPath) {
    return yield* compareFilePair(relativePath, leftPath, rightPath, options, keepContents)
  }

  return {
    left,
    right,
    result: {
      relativePath,
      status: leftPath ? 'leftOnly' : 'rightOnly',
      leftPath,
      rightPath,
      leftSize: left?.size ?? null,
      rightSize: right?.size ?? null,
    },
  }
}

function* compareFilePair(
  relativePath: string,
  leftPath: string,
  rightPath: string,
  options: CompareOptions,
  keepContents: KeepContents,
): Generator<void, CachedDirectoryEntry> {
  const left = openForCompare(leftPath, headBuffers[0])
  try {
    const right = openForCompare(rightPath, headBuffers[1])
    try {
      const equal = (yield* contentsEqual(left, right)) ||
        normalizedTextEqual(left, right, options)
      const status = equal
        ? 'unchanged'
        : left.kind === 'text' && right.kind === 'text' ? 'modified' : 'unsupported'
      if (keepContents && status === 'modified') {
        for (const file of [left, right]) {
          if (isReadWhole(file) && isSettled(file.info)) {
            // The head buffer is reused, so the bytes need a copy.
            keepContents({ path: file.path, identity: fileContentsIdentity(file.info), bytes: new Uint8Array(file.head) })
          }
        }
      }

      return {
        left: left.identity,
        right: right.identity,
        result: equal && !options.includeUnchanged
          ? null
          : {
              relativePath,
              status,
              leftPath,
              rightPath,
              leftSize: left.identity.size,
              rightSize: right.identity.size,
            },
      }
    } finally {
      closeSync(right.descriptor)
    }
  } finally {
    closeSync(left.descriptor)
  }
}

function* contentsEqual(left: OpenFile, right: OpenFile): Generator<void, boolean> {
  if (left.identity.size !== right.identity.size || !left.head.equals(right.head)) {
    return false
  }
  if (isReadWhole(left)) {
    return true
  }

  chunkBuffers ??= [Buffer.alloc(CHUNK_BYTES), Buffer.alloc(CHUNK_BYTES)]
  const [leftChunk, rightChunk] = chunkBuffers
  let offset = left.head.byteLength
  while (true) {
    const leftRead = readSync(left.descriptor, leftChunk, 0, CHUNK_BYTES, offset)
    const rightRead = readSync(right.descriptor, rightChunk, 0, CHUNK_BYTES, offset)
    if (leftRead !== rightRead) {
      return false
    }
    if (leftRead === 0) {
      return true
    }
    if (leftChunk.compare(rightChunk, 0, leftRead, 0, leftRead) !== 0) {
      return false
    }
    offset += leftRead
    yield
  }
}

function normalizedTextEqual(
  left: OpenFile,
  right: OpenFile,
  options: CompareOptions,
) {
  if (
    !(options.ignoreWhitespace || options.ignoreCase) ||
    left.kind !== 'text' ||
    right.kind !== 'text' ||
    left.identity.size > MAX_TEXT_BYTES ||
    right.identity.size > MAX_TEXT_BYTES
  ) {
    return false
  }

  return normalizeCompareText(readText(left), options) === normalizeCompareText(readText(right), options)
}

function readText(file: OpenFile) {
  return isReadWhole(file) ? file.head.toString('utf8') : readFileSync(file.path, 'utf8')
}

function isReadWhole(file: OpenFile) {
  return file.identity.size <= file.head.byteLength
}

function openForCompare(path: string, buffer: Buffer): OpenFile {
  let descriptor: number
  try {
    descriptor = openSync(path, 'r')
  } catch (error) {
    // Reports a file that vanished meanwhile the same way as the cached path.
    statSync(path)
    throw error
  }

  try {
    const info = fstatSync(descriptor, { bigint: true })
    const identity = toFileIdentity(info)
    const bytesRead = readSync(descriptor, buffer, 0, buffer.byteLength, 0)
    const head = buffer.subarray(0, bytesRead)
    return {
      path,
      descriptor,
      info,
      identity,
      kind: detectFileKind(path, identity.size, head.subarray(0, KIND_SAMPLE_BYTES)),
      head,
    }
  } catch (error) {
    closeSync(descriptor)
    throw error
  }
}

/** False for a file that exists but cannot be read. */
function isMissing(path: string) {
  return statSync(path, { throwIfNoEntry: false }) === undefined
}

function statIdentity(path: string) {
  return toFileIdentity(statSync(path, { bigint: true }))
}

function toFileIdentity(info: BigIntStats): FileIdentity {
  return { size: Number(info.size), modifiedMs: Number(info.mtimeMs) }
}

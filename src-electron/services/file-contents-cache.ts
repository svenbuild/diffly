import type { BigIntStats } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const MAX_CACHED_BYTES = 64 * 1024 * 1024
// Also limits the number of small and empty files.
const ENTRY_OVERHEAD_BYTES = 512
// Not every compare ends in a session that clears the cache, for example one
// that was cancelled. Unused bytes therefore leave on their own.
const IDLE_MS = 2 * 60_000
// Several writes within one tick of the file system clock leave the same times.
// Files that changed this recently are therefore not cached.
const SETTLE_MS = 2_000

/**
 * Bytes of files that were read recently. A folder compare reads every changed
 * file; keeping those bytes lets searches, statistics and diffs skip opening
 * the files again. Callers must pass the current identity of the file: an entry
 * with another identity is never returned. The least recently used go first.
 */
export class FileContentsCache {
  private readonly entries = new Map<string, { identity: string; bytes: Uint8Array }>()
  private readonly maxBytes: number
  private size = 0
  private usedAt = 0
  private idleTimer: NodeJS.Timeout | null = null

  constructor(maxBytes = MAX_CACHED_BYTES) {
    this.maxBytes = maxBytes
  }

  get(key: string, identity: string) {
    const entry = this.entries.get(key)
    if (entry?.identity !== identity) {
      return null
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.usedAt = Date.now()
    return entry.bytes
  }

  set(key: string, identity: string, bytes: Uint8Array) {
    this.delete(key)
    this.entries.set(key, { identity, bytes })
    this.usedAt = Date.now()
    this.watchIdle(IDLE_MS)
    this.size += bytes.byteLength + ENTRY_OVERHEAD_BYTES
    for (const oldestKey of this.entries.keys()) {
      if (this.size <= this.maxBytes) {
        return
      }
      this.delete(oldestKey)
    }
  }

  /** Whether `byteLength` more bytes fit without dropping anything. */
  hasRoomFor(byteLength: number) {
    return this.size + byteLength <= this.maxBytes
  }

  clear() {
    this.entries.clear()
    this.size = 0
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private watchIdle(delayMs: number) {
    if (this.idleTimer) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const remainingMs = this.usedAt + IDLE_MS - Date.now()
      if (remainingMs > 0) this.watchIdle(remainingMs)
      else this.clear()
    }, delayMs)
    this.idleTimer.unref()
  }

  private delete(key: string) {
    const entry = this.entries.get(key)
    if (entry) {
      this.size -= entry.bytes.byteLength + ENTRY_OVERHEAD_BYTES
      this.entries.delete(key)
    }
  }
}

export const fileContentsCache = new FileContentsCache()

/** Changes with every write to a settled file, even if size and modified time stay the same. */
export function fileContentsIdentity(info: BigIntStats) {
  return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')
}

export function isSettled(info: BigIntStats) {
  const changedAt = Number(info.mtimeMs > info.ctimeMs ? info.mtimeMs : info.ctimeMs)
  return Date.now() - changedAt > SETTLE_MS
}

export function fileContentsKey(path: string) {
  return `file:${resolve(path)}`
}

/** Reads a whole file; `info` must be fresh stats of the same path. */
export async function readFileContents(path: string, info: BigIntStats): Promise<Uint8Array> {
  const key = fileContentsKey(path)
  const identity = fileContentsIdentity(info)
  const cached = fileContentsCache.get(key, identity)
  if (cached) {
    return cached
  }
  const bytes = await readFile(path)
  if (isSettled(info)) {
    fileContentsCache.set(key, identity, bytes)
  }
  return bytes
}

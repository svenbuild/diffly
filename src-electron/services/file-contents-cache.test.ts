import { mkdtemp, open, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  FileContentsCache,
  fileContentsCache,
  fileContentsIdentity,
  readFileContents,
} from './file-contents-cache'

const bytes = (text: string) => Buffer.from(text)

describe('FileContentsCache', () => {
  it('only returns bytes for the identity they were stored with', () => {
    const cache = new FileContentsCache()
    cache.set('a', '1', bytes('old'))
    expect(cache.get('a', '1')).toEqual(bytes('old'))
    expect(cache.get('a', '2')).toBeNull()
    cache.set('a', '2', bytes('new'))
    expect(cache.get('a', '1')).toBeNull()
    expect(cache.get('a', '2')).toEqual(bytes('new'))
  })

  it('drops the least recently used entries above its limit', () => {
    const cache = new FileContentsCache(10)
    cache.set('a', '1', bytes('aaaa'))
    cache.set('b', '1', bytes('bbbb'))
    expect(cache.hasRoomFor(2)).toBe(true)
    expect(cache.hasRoomFor(3)).toBe(false)
    cache.get('a', '1')
    cache.set('c', '1', bytes('cccc'))
    expect(cache.get('a', '1')).not.toBeNull()
    expect(cache.get('b', '1')).toBeNull()
    cache.set('big', '1', bytes('0123456789ab'))
    expect(cache.get('big', '1')).toBeNull()
    expect(cache.hasRoomFor(10)).toBe(true)
  })
})

describe('readFileContents', () => {
  let root: string
  let path: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-contents-'))
    path = join(root, 'file.txt')
    await writeFile(path, 'one')
  })

  afterEach(async () => {
    fileContentsCache.clear()
    await rm(root, { recursive: true, force: true })
  })

  const read = async () => Buffer.from(await readFileContents(path, await stat(path, { bigint: true }))).toString()

  it('returns the current contents after every kind of write', async () => {
    expect(await read()).toBe('one')
    await writeFile(path, 'three')
    expect(await read()).toBe('three')
    // Same size, and the modified time put back to what it was.
    const { atime, mtime } = await stat(path)
    await writeFile(path, 'seven')
    await utimes(path, atime, mtime)
    expect(await read()).toBe('seven')
  })

  it('identifies a file the same way through its path and an open handle', async () => {
    const handle = await open(path, 'r')
    try {
      expect(fileContentsIdentity(await handle.stat({ bigint: true })))
        .toBe(fileContentsIdentity(await stat(path, { bigint: true })))
    } finally {
      await handle.close()
    }
  })
})

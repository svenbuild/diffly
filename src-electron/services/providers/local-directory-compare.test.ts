import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CompareOptions, DirectoryEntryResult } from '../../../src/lib/types'
import { LocalProvider } from './local-provider'

const MB = 1024 * 1024
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47])

// relative path -> [left contents, right contents, expected status]
const CASES: Record<string, [Buffer | string | null, Buffer | string | null, DirectoryEntryResult['status']]> = {
  'binary.bin': [Buffer.from([1, 0, 2]), Buffer.from([1, 0, 3]), 'unsupported'],
  'binary-equal.bin': [Buffer.from([1, 0, 2]), Buffer.from([1, 0, 2]), 'unchanged'],
  'empty.txt': ['', '', 'unchanged'],
  'empty-left.txt': ['', 'a\n', 'modified'],
  'image.png': [Buffer.concat([PNG_HEADER, Buffer.from('a')]), Buffer.concat([PNG_HEADER, Buffer.from('b')]), 'unsupported'],
  'late-change.txt': ['x'.repeat(200_000) + 'a', 'x'.repeat(200_000) + 'b', 'modified'],
  'late-equal.txt': ['x'.repeat(200_000), 'x'.repeat(200_000), 'unchanged'],
  'left/only.txt': ['a\n', null, 'leftOnly'],
  'longer.txt': ['a\n', 'a\nb\n', 'modified'],
  'many-chunks-changed.txt': ['y'.repeat(2.5 * MB) + 'a', 'y'.repeat(2.5 * MB) + 'b', 'unsupported'],
  'many-chunks-equal.txt': ['y'.repeat(2.5 * MB), 'y'.repeat(2.5 * MB), 'unchanged'],
  'nested/deep/same.txt': ['same\n', 'same\n', 'unchanged'],
  'right/only.txt': [null, 'b\n', 'rightOnly'],
  'text-to-binary.dat': ['text', Buffer.from([0, 0, 0, 0]), 'unsupported'],
  'whitespace.txt': ['a  b\n', 'a b\n', 'modified'],
  'whitespace-long.txt': [`${'a  b\n'.repeat(20_000)}`, `${'a b\n'.repeat(20_000)}`, 'modified'],
  'upper.txt': ['ABC\n', 'abc\n', 'modified'],
}

describe('local directory compare', () => {
  let root: string
  let left: string
  let right: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-directory-compare-'))
    left = join(root, 'left')
    right = join(root, 'right')
    for (const [path, [leftContents, rightContents]] of Object.entries(CASES)) {
      if (leftContents !== null) await write(join(left, path), leftContents)
      if (rightContents !== null) await write(join(right, path), rightContents)
    }
  })

  afterEach(() => rm(root, { recursive: true, force: true }))

  it('classifies every kind of file pair', async () => {
    const entries = await compare(new LocalProvider(), {})

    expect(entries).toEqual(expectedEntries((_path, status) => status !== 'unchanged'))
  })

  it('also returns equal files when unchanged entries are requested', async () => {
    const entries = await compare(new LocalProvider(), { includeUnchanged: true })

    expect(entries).toEqual(expectedEntries(() => true))
  })

  it('applies the whitespace and case options to text files of any size', async () => {
    const provider = new LocalProvider()
    const whitespace = await compare(provider, { ignoreWhitespace: true })
    const both = await compare(provider, { ignoreWhitespace: true, ignoreCase: true })

    expect(whitespace.map((entry) => entry.relativePath)).not.toContain('whitespace.txt')
    expect(whitespace.map((entry) => entry.relativePath)).not.toContain('whitespace-long.txt')
    expect(whitespace.map((entry) => entry.relativePath)).toContain('upper.txt')
    expect(both.map((entry) => entry.relativePath)).not.toContain('upper.txt')
  })

  it('finds a change made between two compares', async () => {
    const provider = new LocalProvider()
    await compare(provider, {})
    await write(join(right, 'nested/deep/same.txt'), 'changed\n')
    await write(join(right, 'longer.txt'), 'a\n')

    const paths = (await compare(provider, {})).map((entry) => entry.relativePath)

    expect(paths).toContain('nested/deep/same.txt')
    expect(paths).not.toContain('longer.txt')
  })

  it('reports the same entries through a polled job and the session opened after it', async () => {
    const provider = new LocalProvider()
    const options = compareOptions({ includeUnchanged: true })
    const { jobId } = await provider.startDirectoryCompare(left, right, options)
    const updates: Array<{ index: number; entry: DirectoryEntryResult | null }> = []
    let total: number | null = null
    for (let done = false; !done;) {
      const response = provider.pollDirectoryCompare(jobId)
      expect(response.error).toBeNull()
      updates.push(...response.updates)
      total = response.totalCount
      done = response.done
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    const entries = updates.sort((a, b) => a.index - b.index).map((update) => update.entry)
    expect(total).toBe(Object.keys(CASES).length)
    expect(entries).toEqual(expectedEntries(() => true))

    const session = await provider.create(
      { kind: 'local', compareMode: 'directory', leftPath: left, rightPath: right },
      options,
    )
    expect(session.entries.map((entry) => entry.path)).toEqual(
      expectedEntries((_path, status) => status !== 'unchanged').map((entry) => entry.relativePath),
    )
  })

  it('lists a file as missing that is deleted while the compare runs', async () => {
    // Creating the worker is the first step after the folders were listed.
    const provider = new LocalProvider(() => {
      rmSync(join(right, 'nested/deep/same.txt'))
      throw new Error('no worker')
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const entries = await compare(provider, { includeUnchanged: true })
    vi.restoreAllMocks()

    expect(entries).toHaveLength(Object.keys(CASES).length)
    expect(entries.find((entry) => entry.relativePath === 'nested/deep/same.txt')?.status).toBe('leftOnly')
  })

  it('fails when a whole side disappears while the compare runs', async () => {
    const provider = new LocalProvider(() => {
      rmSync(right, { recursive: true })
      throw new Error('no worker')
    })
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(compare(provider, {})).rejects.toThrow('ENOENT')
    vi.restoreAllMocks()
  })

  it('opens the current contents of a file that changed after the compare read it', async () => {
    const provider = new LocalProvider()
    const options = compareOptions({})
    const rightText = async () =>
      (await provider.openCompareItem(left, right, 'longer.txt', options)).text?.rightText

    await compare(provider, {})
    expect(await rightText()).toBe('a\nb\n')
    await write(join(right, 'longer.txt'), 'x\ny\n')
    expect(await rightText()).toBe('x\ny\n')
  })

  it('scans the folders again when a session is refreshed', async () => {
    const provider = new LocalProvider()
    const options = compareOptions({})
    const source = { kind: 'local', compareMode: 'directory', leftPath: left, rightPath: right } as const
    const session = await provider.create(source, options)
    await write(join(left, 'new.txt'), 'new\n')

    const refreshed = await provider.refresh({ source, options, entryData: session.entryData })

    expect(refreshed.entries.map((entry) => entry.path)).toContain('new.txt')
  })

  async function compare(provider: LocalProvider, options: Partial<CompareOptions>) {
    const response = await provider.comparePaths(left, right, 'directory', compareOptions(options))
    if (response.kind !== 'directory') throw new Error('Expected a directory compare result.')
    return response.entries
  }

  function expectedEntries(include: (path: string, status: DirectoryEntryResult['status']) => boolean) {
    return Object.keys(CASES)
      .sort()
      .filter((path) => include(path, CASES[path]![2]))
      .map((relativePath) => {
        const [leftContents, rightContents, status] = CASES[relativePath]!
        return {
          relativePath,
          status,
          leftPath: leftContents === null ? null : join(left, relativePath),
          rightPath: rightContents === null ? null : join(right, relativePath),
          leftSize: leftContents === null ? null : Buffer.byteLength(leftContents),
          rightSize: rightContents === null ? null : Buffer.byteLength(rightContents),
        }
      })
  }
})

function compareOptions(options: Partial<CompareOptions>): CompareOptions {
  return { ignoreWhitespace: false, ignoreCase: false, includeUnchanged: false, ...options }
}

async function write(path: string, contents: Buffer | string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

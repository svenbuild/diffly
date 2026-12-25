import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { replaceFile } from './atomic-file'

// Windows refuses to rename onto a file that another program holds open. The
// hook lets a test refuse single renames the same way on every platform.
const hook = vi.hoisted(() => ({ refuse: (_from: string): boolean => false }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (hook.refuse(from)) throw Object.assign(new Error('rename refused'), { code: 'EPERM' })
      return actual.rename(from, to)
    },
  }
})

describe('replaceFile on Windows', () => {
  const platform = process.platform
  let root: string
  let target: string
  let temp: string

  beforeEach(async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' })
    root = await mkdtemp(join(tmpdir(), 'diffly-atomic-'))
    target = join(root, 'file.txt')
    temp = join(root, 'file.txt.tmp')
    await writeFile(target, 'old')
    await writeFile(temp, 'new')
  })

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: platform })
    hook.refuse = () => false
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('replaces the file when renaming onto it is refused', async () => {
    let refused = false
    hook.refuse = (from) => from === temp && !refused && (refused = true)

    await replaceFile(temp, target)

    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readdir(root)).toEqual(['file.txt'])
  })

  it('keeps the old file when the new one cannot take its place', async () => {
    hook.refuse = (from) => from === temp

    await expect(replaceFile(temp, target)).rejects.toThrow('rename refused')

    expect(await readFile(target, 'utf8')).toBe('old')
  })

  it('writes the file when there is no old one any more', async () => {
    let refused = false
    hook.refuse = (from) => from === temp && !refused && (refused = true)
    await rm(target)

    await replaceFile(temp, target)

    expect(await readFile(target, 'utf8')).toBe('new')
  })

  it('names the kept copy when the old file cannot be put back', async () => {
    hook.refuse = (from) => from !== target

    const error = await replaceFile(temp, target).catch((reason: unknown) => reason as Error)

    const kept = (await readdir(root)).find((name) => name !== 'file.txt.tmp')!
    expect(await readFile(join(root, kept), 'utf8')).toBe('old')
    expect((error as Error).message).toContain(kept)
  })
})

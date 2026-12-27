import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { replaceFile } from '../atomic-file'
import { runGit } from '../git/git-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { OperationJournal } from '../review/operation-journal'
import { ConflictService } from './conflict-service'

vi.mock('../atomic-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../atomic-file')>()
  return { ...actual, replaceFile: vi.fn(actual.replaceFile) }
})
const git = vi.hoisted(() => ({ calls: [] as string[][], afterRun: async (_args: string[]) => {} }))
vi.mock('../git/git-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/git-service')>()
  return {
    ...actual,
    runGit: async (...args: Parameters<typeof actual.runGit>) => {
      git.calls.push(args[1])
      const result = await actual.runGit(...args)
      await git.afterRun(args[1])
      return result
    },
  }
})

describe('ConflictService integration', () => {
  let root: string
  let sessions: DiffSessionService | undefined
  let sessionId: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-conflict-'))
    await runGit(root, ['init'])
    await runGit(root, ['config', 'user.name', 'Diffly Test'])
    await runGit(root, ['config', 'user.email', 'diffly@example.test'])
  })

  afterEach(async () => {
    if (sessions && sessionId) {
      sessions.dispose(sessionId)
    }
    sessions = undefined
    sessionId = undefined
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('loads all index stages, resolves and stages, then restores the unmerged index', async () => {
    const { path, session, entry } = await openConflict()
    const reviewDiff = await sessions!.openEntry(session.sessionId, entry!.id, {
      ignoreCase: false,
      ignoreWhitespace: false,
    })
    expect(reviewDiff.text?.leftText).toBe('current\n')
    expect(reviewDiff.text?.rightText).toBe('incoming\n')
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    expect(conflict.base?.contents).toBe('base\n')
    expect(conflict.current?.contents).toBe('current\n')
    expect(conflict.incoming?.contents).toBe('incoming\n')
    expect(conflict.markerContents).toContain('<<<<<<<')

    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).toBe('')
    expect(await readFile(path, 'utf8')).toBe('current\n')

    await service.undoResolution(session.sessionId)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).not.toBe('')
    expect(await readFile(path, 'utf8')).toContain('<<<<<<<')
  })

  it.each(['resolution', 'undo'])('does not overwrite text that is newer than the %s', async (newerThan) => {
    const { path, session, entry } = await openConflict()
    const journal = new OperationJournal(join(root, '.journal'))
    const service = new ConflictService(sessions!, journal)
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    if (newerThan === 'undo') {
      // The undo works, only its entry cannot be removed from the file.
      const failing = vi.spyOn(journal as unknown as { write(): Promise<void> }, 'write').mockRejectedValue(new Error('disk full'))
      await service.undoResolution(session.sessionId)
      expect(await readFile(path, 'utf8')).toContain('<<<<<<<')
      failing.mockRestore()
      expect(await journal.latest(session.sessionId)).toBeNull()
    }
    await writeFile(path, 'newer\n')

    await expect(service.undoResolution(session.sessionId)).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe('newer\n')
  })

  it.each([['committed', ['commit', '-m', 'merge']], ['aborted', ['merge', '--abort']]])('refuses to undo once the merge is %s', async (_name, command) => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    await runGit(root, command)
    await expect(service.undoResolution(session.sessionId)).rejects.toThrow('committed or aborted')
    expect(await readFile(path, 'utf8')).toBe('current\n')
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).toBe('')
  })

  it('reports a resolution and its undo as done although the refresh after it fails', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    vi.spyOn(sessions!, 'refresh').mockRejectedValue(new Error('Git is busy'))
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    expect(await readFile(path, 'utf8')).toBe('current\n')
    await service.undoResolution(session.sessionId)
    expect(await readFile(path, 'utf8')).toContain('<<<<<<<')
  })

  it('can undo later when the file could not be written at first', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    vi.mocked(replaceFile).mockRejectedValueOnce(new Error('folder is read-only'))
    await expect(service.undoResolution(session.sessionId)).rejects.toThrow('read-only')
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).toBe('')
    await service.undoResolution(session.sessionId)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).not.toBe('')
    expect(await readFile(path, 'utf8')).toContain('<<<<<<<')
  })

  it.each(['staged later', 'saved while Git ran'])('refuses to undo when a newer version was %s', async (kind) => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    if (kind === 'saved while Git ran') {
      git.afterRun = async ([command]) => { if (command === 'add') await writeFile(path, 'newer\n') }
    }
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    git.afterRun = async () => {}
    if (kind === 'staged later') {
      await writeFile(path, 'newer\n')
      await runGit(root, ['add', '--', entry!.path])
      await writeFile(path, 'current\n')
    }
    await expect(service.undoResolution(session.sessionId)).rejects.toThrow(`${entry!.path} changed after`)
    const kept = kind === 'staged later' ? (await runGit(root, ['show', `:${entry!.path}`])).stdout : await readFile(path, 'utf8')
    expect(kept).toBe('newer\n')
  })

  it('gives a file merged from two kinds of line endings only one', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const { revision } = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: revision,
      resolution: { kind: 'contents', contents: 'current\nincoming\r\n', format: { lineEnding: 'lf' } },
    })
    expect(await readFile(path, 'utf8')).toBe('current\nincoming\n')
  })

  it('resolves and undoes a conflict with a full journal', async () => {
    const { path, session, entry } = await openConflict()
    const journal = new OperationJournal(join(root, '.journal'))
    const other = await journal.start({ kind: 'partialChange', sessionId: 'other', entryId: 'entry' }, null)
    await journal.complete(other, { type: 'file', contents: 'x'.repeat(128 * 1024 * 1024 - 400) })
    const service = new ConflictService(sessions!, journal)
    const conflict = await service.open(session.sessionId, entry!.id)

    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    expect(await readFile(path, 'utf8')).toBe('current\n')
    await service.undoResolution(session.sessionId)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).not.toBe('')
    expect(await readFile(path, 'utf8')).toContain('<<<<<<<')
  })

  it('keeps the merged text of the user when resolving fails', async () => {
    const { path, session, entry } = await openConflict()
    await writeFile(path, 'merged by hand\n')
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    // Another git process holds the index, so neither staging nor restoring it works.
    await writeFile(join(root, '.git', 'index.lock'), '')

    await expect(service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })).rejects.not.toThrow('could not be restored')

    expect(await readFile(path, 'utf8')).toBe('merged by hand\n')
  })

  it.each([true, false])('keeps what another program writes while a resolution is staged (staging fails: %s)', async (fails) => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const { revision } = await service.open(session.sessionId, entry!.id)
    git.afterRun = async (args) => {
      if (args[0] !== 'add') return
      git.afterRun = async () => {}
      await writeFile(path, 'from another program\n')
      if (fails) throw new Error('index.lock')
      // As if it had been written right before Git read the file.
      await runGit(root, ['add', '--', entry!.path])
    }

    await expect(service.resolve({
      sessionId: session.sessionId, entryId: entry!.id, expectedRevision: revision,
      resolution: { kind: 'contents', contents: 'typed\n' },
    })).rejects.toThrow('newer version of another program')

    expect(await readFile(path, 'utf8')).toBe('from another program\n')
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).not.toBe('')
  })

  it('keeps what another program writes right after the resolution was written', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const { revision } = await service.open(session.sessionId, entry!.id)
    const actual = await vi.importActual<typeof import('../atomic-file')>('../atomic-file')
    vi.mocked(replaceFile).mockImplementation(async (from, to) => {
      await actual.replaceFile(from, to)
      if (to === path) await writeFile(path, 'from another program\n')
    })
    try {
      await expect(service.resolve({
        sessionId: session.sessionId, entryId: entry!.id, expectedRevision: revision,
        resolution: { kind: 'contents', contents: 'typed\n' },
      })).rejects.toThrow('newer version of another program')
    } finally {
      vi.mocked(replaceFile).mockImplementation(actual.replaceFile)
    }
    expect(await readFile(path, 'utf8')).toBe('from another program\n')
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).not.toBe('')
  })

  it('resolves with the merged text on the second try after Git was locked', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const { revision } = await service.open(session.sessionId, entry!.id)
    const resolve = () => service.resolve({
      sessionId: session.sessionId, entryId: entry!.id, expectedRevision: revision,
      resolution: { kind: 'contents', contents: 'typed\n' },
    })
    const lock = join(root, '.git', 'index.lock')
    await writeFile(lock, '')
    await expect(resolve()).rejects.toThrow('index.lock')
    await rm(lock)
    await resolve()
    // Git for Windows checks the file out with CRLF, and the resolution keeps that.
    expect(await readFile(path, 'utf8')).toMatch(/^typed\r?\n$/)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout).toBe('')
  })

  it.each(['text', 'binary', 'staged'])('keeps a newer version that came during the journal write (%s)', async (kind) => {
    const { path, session, entry } = await openConflict()
    const binary = Buffer.from([0, 1, 2])
    if (kind === 'binary') await writeFile(path, binary)
    const newer = kind === 'binary' ? Buffer.from([0, 9, 9]) : Buffer.from('newer\n')
    const journal = new OperationJournal(join(root, '.journal'))
    const start = journal.start.bind(journal)
    journal.start = async (...args) => {
      const id = await start(...args)
      await writeFile(path, newer)
      if (kind === 'staged') await runGit(root, ['add', '--', entry!.path])
      return id
    }
    const service = new ConflictService(sessions!, journal)
    const conflict = await service.open(session.sessionId, entry!.id)

    await expect(service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })).rejects.toThrow(/STALE_DOCUMENT|NO_LONGER_CONFLICTED/)
    expect(await readFile(path)).toEqual(newer)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout === '').toBe(kind === 'staged')
    await expect(service.undoResolution(session.sessionId)).rejects.toThrow('no conflict resolution')
  })

  it('says so when the conflict cannot be put back', async () => {
    const { session, entry } = await openConflict()
    const journal = new OperationJournal(join(root, '.journal'))
    journal.complete = async () => {
      await writeFile(join(root, '.git', 'index.lock'), '')
      throw new Error('disk full')
    }
    const service = new ConflictService(sessions!, journal)
    const conflict = await service.open(session.sessionId, entry!.id)

    await expect(service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })).rejects.toThrow(/disk full.*could not be restored/s)
  })

  it('leaves later edits alone when undoing a resolution fails', async () => {
    const { path, session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    await writeFile(path, 'edited after resolving\n')
    await writeFile(join(root, '.git', 'index.lock'), '')

    await expect(service.undoResolution(session.sessionId)).rejects.toThrow()

    expect(await readFile(path, 'utf8')).toBe('edited after resolving\n')
  })

  it('restores the index in one step', async () => {
    const { session, entry } = await openConflict()
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })
    git.calls.length = 0

    await service.undoResolution(session.sessionId)

    // A lock between two writes would leave the index without the file.
    expect(git.calls.filter(([command]) => command === 'update-index')).toHaveLength(1)
    expect((await runGit(root, ['ls-files', '--unmerged'])).stdout.trim().split('\n')).toHaveLength(3)
  })

  // Windows does not allow quotes in file names.
  it.skipIf(process.platform === 'win32')('restores a file with quotes in its name and no other', async () => {
    const { session, entry } = await openConflict('"victim.txt"')
    await writeFile(join(root, 'victim.txt'), 'staged\n')
    await runGit(root, ['add', '--', 'victim.txt'])
    const service = new ConflictService(sessions!, new OperationJournal(join(root, '.journal')))
    const conflict = await service.open(session.sessionId, entry!.id)
    await service.resolve({
      sessionId: session.sessionId,
      entryId: entry!.id,
      expectedRevision: conflict.revision,
      resolution: { kind: 'side', side: 'current' },
    })

    await service.undoResolution(session.sessionId)

    expect((await runGit(root, ['show', ':victim.txt'])).stdout).toBe('staged\n')
    expect((await runGit(root, ['ls-files', '-z', '--unmerged'])).stdout.match(/"victim\.txt"/g)).toHaveLength(3)
  })

  async function openConflict(name = 'file.txt') {
    const path = join(root, name)
    await writeFile(path, 'base\n')
    await runGit(root, ['add', '--', name])
    await runGit(root, ['commit', '-m', 'base'])
    const mainBranch = (await runGit(root, ['branch', '--show-current'])).stdout.trim()
    await runGit(root, ['checkout', '-b', 'incoming'])
    await writeFile(path, 'incoming\n')
    await runGit(root, ['commit', '-am', 'incoming'])
    await runGit(root, ['checkout', mainBranch])
    await writeFile(path, 'current\n')
    await runGit(root, ['commit', '-am', 'current'])
    const merge = await runGit(root, ['merge', 'incoming'], { allowNonZeroExit: true })
    expect(merge.exitCode).not.toBe(0)

    const provider = new GitProvider()
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: provider })
    const source: DiffSource = {
      kind: 'git',
      repoPath: root,
      repositoryRoot: root,
      selection: { kind: 'workingTree', initialScope: 'all' },
    }
    const session = await sessions.create(source, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entry = session.entries.find((item) => item.status === 'conflicted')
    expect(entry?.conflictKind).toBe('UU')
    return { path, session, entry }
  }
})

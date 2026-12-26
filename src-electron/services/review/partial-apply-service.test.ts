import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import * as atomicFile from '../atomic-file'
import { DiffSessionService } from '../diff/diff-session-service'
import { runGit } from '../git/git-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { OperationJournal } from './operation-journal'
import { PartialApplyService } from './partial-apply-service'

vi.mock('../atomic-file', { spy: true })

describe('PartialApplyService integration', () => {
  let root: string
  let sessions: DiffSessionService | undefined
  let sessionId: string | undefined

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-partial-git-'))
    await runGit(root, ['init'])
    await runGit(root, ['config', 'user.name', 'Diffly Test'])
    await runGit(root, ['config', 'user.email', 'diffly@example.test'])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    if (sessions && sessionId) {
      sessions.dispose(sessionId)
    }
    sessions = undefined
    sessionId = undefined
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('copies only a selected local hunk and can undo it', async () => {
    const left = join(root, 'left.txt')
    const right = join(root, 'right.txt')
    const original = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`)
    const changed = [...original]
    changed[1] = 'first change'
    changed[20] = 'second change'
    await writeFile(left, original.join('\n') + '\n')
    await writeFile(right, changed.join('\n') + '\n')
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({ kind: 'local', compareMode: 'file', leftPath: left, rightPath: right }, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entryId = session.entries[0]!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.journal')))
    const hunks = await service.listHunks(sessionId, entryId)
    expect(hunks).toHaveLength(2)
    const [leftDocument, rightDocument] = await Promise.all([
      sessions.openDocument({ kind: 'local', sessionId, entryId, side: 'left' }),
      sessions.openDocument({ kind: 'local', sessionId, entryId, side: 'right' }),
    ])
    await service.apply({ sessionId, entryId, operation: 'applyLeftToRight',
      selections: [{ fingerprint: hunks[0]!.fingerprint }],
      leftRevision: leftDocument.revision, rightRevision: rightDocument.revision })
    expect(await readFile(right, 'utf8')).not.toContain('first change')
    expect(await readFile(right, 'utf8')).toContain('second change')
    await service.undoLast(sessionId)
    expect(await readFile(right, 'utf8')).toBe(changed.join('\n') + '\n')
  })

  it.each(['an earlier run', 'this run'])('discards and undoes with a journal that is full from %s', async (origin) => {
    const path = join(root, 'file.txt')
    await writeFile(path, 'one\n')
    await runGit(root, ['add', '--', 'file.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path, 'changed\n')
    const directory = join(root, '.git', 'journal')
    const full = new OperationJournal(directory)
    const other = await full.start({ kind: 'partialChange', sessionId: 'other', entryId: 'entry' }, null)
    await full.complete(other, { type: 'file', contents: 'x'.repeat(128 * 1024 * 1024 - 400) })

    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'unstaged' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === 'unstaged')!.id
    const service = new PartialApplyService(sessions, origin === 'this run' ? full : new OperationJournal(directory))
    const [hunk] = await service.listHunks(sessionId, entryId)
    const { revision } = await sessions.openDocument({ kind: 'gitWorktree', sessionId, entryId })

    await service.apply({
      sessionId, entryId, operation: 'discard', selections: [{ fingerprint: hunk!.fingerprint }],
      leftRevision: null, rightRevision: revision,
    })
    expect(await readFile(path, 'utf8')).toBe('one\n')
    await service.undoLast(sessionId)
    expect(await readFile(path, 'utf8')).toBe('changed\n')
  })

  it('stores the undo data before it changes the file, and undoes also when the journal cannot be saved after', async () => {
    const path = join(root, 'file.txt')
    await writeFile(path, 'one\n')
    await runGit(root, ['add', '--', 'file.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path, 'changed\n')
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'unstaged' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    const id = sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === 'unstaged')!.id
    const directory = join(root, '.git', 'journal')
    const service = new PartialApplyService(sessions, new OperationJournal(directory))
    const [hunk] = await service.listHunks(id, entryId)
    const { revision } = await sessions.openDocument({ kind: 'gitWorktree', sessionId: id, entryId })
    const discard = () => service.apply({
      sessionId: id, entryId, operation: 'discard', selections: [{ fingerprint: hunk!.fingerprint }],
      leftRevision: null, rightRevision: revision,
    })
    const diskFull = () => vi.spyOn(atomicFile, 'replaceFile').mockRejectedValue(new Error('disk full'))

    let full = diskFull()
    await expect(discard()).rejects.toThrow('disk full')
    expect(await readFile(path, 'utf8')).toBe('changed\n')
    full.mockRestore()

    const save = sessions.saveDocument.bind(sessions)
    vi.spyOn(sessions, 'saveDocument').mockImplementationOnce(async (request) => {
      expect(await readFile(join(directory, 'operations.json'), 'utf8')).toContain('"contents":"changed\\n"')
      const saved = await save(request)
      full = diskFull()
      return saved
    })
    await discard()
    full.mockRestore()
    expect(await readFile(path, 'utf8')).toBe('one\n')
    await service.undoLast(id)
    expect(await readFile(path, 'utf8')).toBe('changed\n')
  })

  /** Runs `change` after the journal was written and before the operation goes on. */
  function changeAfterJournalWrite(change: () => Promise<unknown>) {
    const start = OperationJournal.prototype.start
    vi.spyOn(OperationJournal.prototype, 'start').mockImplementationOnce(async function (this: OperationJournal, ...args) {
      const id = await start.apply(this, args)
      await change()
      return id
    })
  }

  async function openWorkingTree(name: string, scope: string) {
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    const id = sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === scope && item.path === name)!.id
    const journal = new OperationJournal(join(root, '.git', 'journal'))
    const service = new PartialApplyService(sessions, journal)
    const hunks = await service.listHunks(id, entryId)
    const target = { kind: scope === 'staged' ? 'gitIndex' as const : 'gitWorktree' as const, sessionId: id, entryId }
    const { revision } = await sessions.openDocument(target)
    const apply = (operation: 'stage' | 'unstage' | 'discard', hunk = 0) => service.apply({
      sessionId: id, entryId, operation, selections: [{ fingerprint: hunks[hunk]!.fingerprint }],
      leftRevision: null, rightRevision: revision,
    })
    return { apply, undo: () => service.undoLast(id), journal, service, id, entryId }
  }

  const lines = (first: string, last: string) =>
    [first, ...Array.from({ length: 20 }, (_, index) => `line ${index}`), last, ''].join('\n')

  async function commitLines(name: string) {
    await writeFile(join(root, name), lines('one', 'two'))
    await runGit(root, ['add', '--', name])
    await runGit(root, ['commit', '-m', 'initial'])
  }

  it.each(['stage', 'unstage'] as const)('does not %s when another program staged during the journal write', async (operation) => {
    const path = join(root, 'file.txt')
    await commitLines('file.txt')
    await writeFile(path, lines('ONE', 'two'))
    if (operation === 'unstage') await runGit(root, ['add', '--', 'file.txt'])
    const { apply, undo } = await openWorkingTree('file.txt', operation === 'stage' ? 'unstaged' : 'staged')
    changeAfterJournalWrite(async () => {
      await writeFile(path, lines('ONE', 'newer'))
      await runGit(root, ['add', '--', 'file.txt'])
    })

    await expect(apply(operation)).rejects.toThrow('STALE_DOCUMENT')
    await expect(undo()).rejects.toThrow('no operation to undo')
    expect((await runGit(root, ['show', ':file.txt'])).stdout).toBe(lines('ONE', 'newer'))
  })

  it('does not discard to an old version when another program staged during the journal write', async () => {
    const path = join(root, 'file.txt')
    await commitLines('file.txt')
    await writeFile(path, lines('ONE', 'two'))
    const { apply } = await openWorkingTree('file.txt', 'unstaged')
    changeAfterJournalWrite(() => runGit(root, ['add', '--', 'file.txt']))
    await expect(apply('discard')).rejects.toThrow('STALE_DOCUMENT')
    expect(await readFile(path, 'utf8')).toBe(lines('ONE', 'two'))
  })

  it('does not stage an untracked file that changed during the journal write', async () => {
    const path = join(root, 'new.txt')
    await writeFile(path, 'one\n')
    const { apply } = await openWorkingTree('new.txt', 'untracked')
    changeAfterJournalWrite(() => writeFile(path, 'newer\n'))

    await expect(apply('stage')).rejects.toThrow('STALE_DOCUMENT')
    expect((await runGit(root, ['ls-files'])).stdout).toBe('')
  })

  async function openTwoChanges() {
    await commitLines('file.txt')
    await writeFile(join(root, 'file.txt'), lines('ONE', 'TWO'))
    const staged = async () => (await runGit(root, ['show', ':file.txt'])).stdout
    return { ...await openWorkingTree('file.txt', 'unstaged'), staged }
  }

  it('refuses a stage click that read the index before the click ahead of it staged', async () => {
    const { apply, undo, journal, staged } = await openTwoChanges()
    // The second click has read the index when it writes the journal. It goes on after the first one is done.
    const start = journal.start.bind(journal)
    let first: Promise<unknown> | undefined
    let second: Promise<unknown> | undefined
    let releaseFirst = () => {}
    await new Promise<void>((secondWaits) => {
      vi.spyOn(journal, 'start').mockImplementation(async (...args) => {
        const id = await start(...args)
        if (!second) {
          second = apply('stage', 1)
          second.catch(() => undefined)
          await new Promise<void>((resolve) => { releaseFirst = resolve })
        } else {
          secondWaits()
          releaseFirst()
          await first
        }
        return id
      })
      first = apply('stage', 0)
    })

    await first
    await expect(second).rejects.toThrow('STALE_DOCUMENT')
    expect(await staged()).toBe(lines('ONE', 'two'))
    await undo()
    expect(await staged()).toBe(lines('one', 'two'))
  })

  it('accepts only one of two stage clicks that go on at the same moment', async () => {
    const { apply, undo, journal, staged } = await openTwoChanges()
    const start = journal.start.bind(journal)
    let waiting = 0
    let release = () => {}
    const both = new Promise<void>((resolve) => { release = resolve })
    vi.spyOn(journal, 'start').mockImplementation(async (...args) => {
      const id = await start(...args)
      if ((waiting += 1) === 2) release()
      await both
      return id
    })

    const results = await Promise.allSettled([apply('stage', 0), apply('stage', 1)])
    expect(results.map((result) => result.status === 'rejected' ? result.reason.message : 'staged').sort())
      .toEqual(['STALE_DOCUMENT', 'staged'])
    await undo()
    expect(await staged()).toBe(lines('one', 'two'))
  })

  it('undoes two stage clicks one by one when the second starts after the first', async () => {
    const { service, id, entryId, undo, staged } = await openTwoChanges()
    for (const expected of [lines('ONE', 'two'), lines('ONE', 'TWO')]) {
      const [hunk] = await service.listHunks(id, entryId)
      const { revision } = await sessions!.openDocument({ kind: 'gitWorktree', sessionId: id, entryId })
      await service.apply({
        sessionId: id, entryId, operation: 'stage', selections: [{ fingerprint: hunk!.fingerprint }],
        leftRevision: null, rightRevision: revision,
      })
      expect(await staged()).toBe(expected)
    }

    await undo()
    expect(await staged()).toBe(lines('ONE', 'two'))
    await undo()
    expect(await staged()).toBe(lines('one', 'two'))
  })

  it.each(['stage', 'unstage'] as const)('never changes another place when old buttons %s before the list is read again', async (operation) => {
    // The same lines again and again, so that an old change also fits in other places.
    const base = Array.from({ length: 60 }, (_, index) => ['a', 'b', 'c'][index % 3]!)
    const text = (list: string[]) => `${list.join('\n')}\n`
    await commitFile('file.txt', text(base))
    const added = base.toSpliced(1, 0, 'new 1', 'new 2', 'new 3')
    await writeFile(join(root, 'file.txt'), text(added.with(43, 'last')))
    if (operation === 'unstage') await runGit(root, ['add', '--', 'file.txt'])
    const { service, id, entryId, undo } = await openWorkingTree('file.txt', operation === 'stage' ? 'unstaged' : 'staged')
    const index = async () => (await runGit(root, ['show', ':file.txt'])).stdout
    const [first, last] = await service.listHunks(id, entryId)
    const click = async (hunk: typeof first) => {
      const { revision } = await sessions!.openDocument({ kind: operation === 'stage' ? 'gitWorktree' : 'gitIndex', sessionId: id, entryId })
      await service.apply({
        sessionId: id, entryId, operation, selections: [{ fingerprint: hunk!.fingerprint }], leftRevision: null, rightRevision: revision,
      })
    }
    const before = await index()

    await click(first)
    const after = await index()
    expect(after).toBe(text(operation === 'stage' ? added : base.with(40, 'last')))
    await expect(click(first)).rejects.toThrow('PATCH_DOES_NOT_APPLY')
    await expect(click(last)).rejects.toThrow('PATCH_DOES_NOT_APPLY')
    expect(await index()).toBe(after)
    await undo()
    expect(await index()).toBe(before)

    // All changes are gone from the comparison now, but its old button is clicked once more.
    await click(first)
    await click((await service.listHunks(id, entryId))[0])
    const done = await index()
    await expect(click(last)).rejects.toThrow('PATCH_DOES_NOT_APPLY')
    await expect(click(first)).rejects.toThrow('PATCH_DOES_NOT_APPLY')
    expect(await index()).toBe(done)
  })

  it.each([
    ['staged', false], ['committed', false], ['committed', true],
  ])('undoes a discard after the file was %s, but not over newer text (%s)', async (action, newer) => {
    const path = join(root, 'file.txt')
    await commitLines('file.txt')
    await writeFile(path, lines('ONE', 'TWO'))
    const { apply, undo } = await openWorkingTree('file.txt', 'unstaged')
    await apply('discard')
    // The same text written again, like stash and pop, is not newer.
    await writeFile(path, newer ? 'newer\n' : lines('one', 'TWO'))
    await runGit(root, ['add', '--', 'file.txt'])
    if (action === 'committed') await runGit(root, ['commit', '-m', 'other'])
    if (newer) await expect(undo()).rejects.toThrow('changed after the operation')
    else await undo()
    expect(await readFile(path, 'utf8')).toBe(newer ? 'newer\n' : lines('ONE', 'TWO'))
  })

  it('does not wait for a comparison that hangs', async () => {
    await writeFile(join(root, 'new.txt'), 'one\n')
    const { apply, undo, service } = await openWorkingTree('new.txt', 'untracked')
    const open = sessions!.openEntryForSearch.bind(sessions)
    let release = () => {}
    vi.spyOn(sessions!, 'openEntryForSearch').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve })
      return open(...args)
    })
    const hanging = service.apply({
      sessionId: 'dead network drive', entryId: 'entry', operation: 'stage', selections: [], leftRevision: null, rightRevision: null,
    })

    await apply('stage')
    await undo()
    release()
    await expect(hanging).rejects.toThrow()
  })

  it.each(['once', 'from then on'])('undoes a discarded untracked file when the journal cannot be read %s', async (duration) => {
    const path = join(root, 'new.txt')
    const journalPath = join(root, '.git', 'journal', 'operations.json')
    await writeFile(path, 'only copy\n')
    const { apply, undo, journal } = await openWorkingTree('new.txt', 'untracked')
    const complete = journal.complete.bind(journal)
    vi.spyOn(journal, 'complete').mockImplementationOnce(async (...args) => {
      const contents = await readFile(journalPath)
      await rm(journalPath)
      await mkdir(journalPath)
      await complete(...args)
      if (duration === 'once') {
        await rm(journalPath, { recursive: true })
        await writeFile(journalPath, contents)
      }
    })

    await apply('discard')
    await expect(readFile(path)).rejects.toThrow('ENOENT')
    await undo()
    expect(await readFile(path, 'utf8')).toBe('only copy\n')
    await expect(undo()).rejects.toThrow(duration === 'once' ? 'no operation to undo' : /EISDIR|EPERM|EACCES/)
  })

  it('does not copy a change whose source changed during the journal write', async () => {
    const [left, right] = [join(root, 'left.txt'), join(root, 'right.txt')]
    await writeFile(left, 'left\n')
    await writeFile(right, 'right\n')
    sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const session = await sessions.create({ kind: 'local', compareMode: 'file', leftPath: left, rightPath: right }, { ignoreCase: false, ignoreWhitespace: false })
    const id = sessionId = session.sessionId
    const entryId = session.entries[0]!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.journal')))
    const [hunk] = await service.listHunks(id, entryId)
    const revision = async (side: 'left' | 'right') =>
      (await sessions!.openDocument({ kind: 'local', sessionId: id, entryId, side })).revision
    const request = {
      sessionId: id, entryId, operation: 'applyLeftToRight' as const, selections: [{ fingerprint: hunk!.fingerprint }],
      leftRevision: await revision('left'), rightRevision: await revision('right'),
    }
    changeAfterJournalWrite(() => writeFile(left, 'newer\n'))

    await expect(service.apply(request)).rejects.toThrow('STALE_DOCUMENT')
    expect(await readFile(right, 'utf8')).toBe('right\n')
  })

  it('keeps the undo of other comparisons when an untracked file cannot be discarded', async () => {
    const path = join(root, 'new.txt')
    await writeFile(path, 'one\n')
    const { apply } = await openWorkingTree('new.txt', 'untracked')
    const complete = vi.spyOn(OperationJournal.prototype, 'complete')
    complete.mockClear()
    changeAfterJournalWrite(() => writeFile(path, 'newer\n'))

    await expect(apply('discard')).rejects.toThrow('STALE_DOCUMENT')
    // Only complete() drops old entries.
    expect(complete).not.toHaveBeenCalled()
    complete.mockRestore()
    expect(await readFile(path, 'utf8')).toBe('newer\n')
  })

  it('leaves it to the window to read the list again after a change and its undo', async () => {
    const path = join(root, 'file.txt')
    await writeFile(path, 'base\n')
    await runGit(root, ['add', '--', 'file.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    await writeFile(path, 'changed\n')
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === 'unstaged')!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.git', 'journal')))
    const [hunk] = await service.listHunks(sessionId, entryId)
    const { revision } = await sessions.openDocument({ kind: 'gitWorktree', sessionId, entryId })
    const refresh = vi.spyOn(sessions, 'refresh')

    await service.apply({
      sessionId, entryId, operation: 'discard', selections: [{ fingerprint: hunk!.fingerprint }],
      leftRevision: null, rightRevision: revision,
    })
    expect(await readFile(path, 'utf8')).toBe('base\n')
    await service.undoLast(sessionId)
    expect(await readFile(path, 'utf8')).toBe('changed\n')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('stages and discards an untracked file and undoes both', async () => {
    await writeFile(join(root, 'tracked.txt'), 'base\n')
    await runGit(root, ['add', '--', 'tracked.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    const path = join(root, 'new.txt')
    await writeFile(path, 'one\ntwo')
    const status = async () => (await runGit(root, ['status', '--porcelain', '--', 'new.txt', 'right'])).stdout

    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const id = session.sessionId
    const entryId = session.entries.find((item) => item.scope === 'untracked' && item.path === 'new.txt')!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.git', 'journal')))
    const apply = async (operation: 'stage' | 'discard') => {
      const [hunk] = await service.listHunks(id, entryId)
      const { revision } = await sessions!.openDocument({ kind: 'gitWorktree', sessionId: id, entryId })
      await service.apply({
        sessionId: id, entryId, operation, selections: [{ fingerprint: hunk!.fingerprint }],
        leftRevision: null, rightRevision: revision,
      })
    }

    await apply('stage')
    expect(await status()).toBe('A  new.txt\n')
    await service.undoLast(id)
    expect(await status()).toBe('?? new.txt\n')

    if (process.platform !== 'win32') await chmod(path, 0o700)
    await apply('discard')
    expect(await status()).toBe('')
    await service.undoLast(id)
    expect(await status()).toBe('?? new.txt\n')
    expect(await readFile(path, 'utf8')).toBe('one\ntwo')
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o700)

    // Undo could not write these bytes again.
    const unknown = Buffer.from([0x6f, 0x81, 0xe9, 0x0a])
    await writeFile(path, unknown)
    await expect(apply('discard')).rejects.toThrow('nothing was discarded')
    expect(await readFile(path)).toEqual(unknown)

    await writeFile(path, 'one\r\ntwo\n')
    await apply('discard')
    await service.undoLast(id)
    expect(await readFile(path, 'utf8')).toBe('one\r\ntwo\n')

    // The file changed after its buttons were loaded.
    await writeFile(path, 'one\n')
    const [shown] = await service.listHunks(id, entryId)
    const discardShown = async () => {
      const { revision } = await sessions!.openDocument({ kind: 'gitWorktree', sessionId: id, entryId })
      await service.apply({
        sessionId: id, entryId, operation: 'discard', selections: [{ fingerprint: shown!.fingerprint }],
        leftRevision: null, rightRevision: revision,
      })
    }
    await writeFile(path, 'one\nnewer\n')
    await expect(discardShown()).rejects.toThrow('PATCH_DOES_NOT_APPLY')
    await writeFile(path, 'one\n')
    await runGit(root, ['add', '--', 'new.txt'])
    await expect(discardShown()).rejects.toThrow('STALE_DOCUMENT')
    expect(await readFile(path, 'utf8')).toBe('one\n')
    await runGit(root, ['rm', '--cached', '-q', '--', 'new.txt'])

    // Without undo data the file must stay.
    const start = vi.spyOn(OperationJournal.prototype, 'start').mockRejectedValueOnce(new Error('disk full'))
    await expect(apply('discard')).rejects.toThrow('disk full')
    start.mockRestore()
    expect(await readFile(path, 'utf8')).toBe('one\n')
  })

  async function openIn(scope: 'all' | 'untracked', name: string) {
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'all' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    const id = sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === scope && item.path === name)!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.git', 'journal')))
    const discard = async () => {
      const hunks = await service.listHunks(id, entryId)
      const { revision } = await sessions!.openDocument({ kind: 'gitWorktree', sessionId: id, entryId })
      await service.apply({
        sessionId: id, entryId, operation: 'discard',
        selections: hunks.map(({ fingerprint }) => ({ fingerprint })), leftRevision: null, rightRevision: revision,
      })
    }
    return { discard, undo: () => service.undoLast(id) }
  }

  const gitState = async () => (await Promise.all([
    runGit(root, ['ls-files', '--stage', '--debug']), runGit(root, ['status', '--porcelain=v2']),
  ])).map(({ stdout }) => stdout)

  async function commitFile(name: string, contents: string) {
    await writeFile(join(root, name), contents)
    await runGit(root, ['add', '--', name])
    await runGit(root, ['commit', '-m', 'initial'])
  }

  it.each([
    { name: 'file.txt', state: 'inHead', mode: 0o644 },
    { name: '[id].ts', state: 'inHead', mode: 0o644 },
    { name: 'run.sh', state: 'inHead', mode: 0o755 },
    { name: '[id].ts', state: 'untracked', mode: 0o644 },
    { name: 'run.sh', state: 'untracked', mode: 0o755 },
    { name: 'file.txt', state: 'intentToAdd', mode: 0o644 },
    { name: 'file.txt', state: 'renamedInIndex', mode: 0o644 },
    { name: 'notes', state: 'renamedIntoFolderInIndex', mode: 0o644 },
  ])('discards $name ($state, mode $mode) in All and undoes it exactly', async ({ name, state, mode }) => {
    const path = join(root, name)
    await commitFile('i.ts', 'other\n')
    if (state === 'inHead') {
      await commitFile(name, 'old\n')
      await runGit(root, ['rm', '--cached', '-q', '--', name])
    }
    if (state === 'renamedInIndex') {
      await commitFile(name, 'old\n')
      await runGit(root, ['mv', '--', name, 'moved.txt'])
    }
    if (state === 'renamedIntoFolderInIndex') {
      await commitFile(name, 'old\n')
      const oid = (await runGit(root, ['rev-parse', `HEAD:${name}`])).stdout.trim()
      await runGit(root, ['rm', '--cached', '-q', '--', name])
      await runGit(root, ['update-index', '--add', '--cacheinfo', '100644', oid, `${name}/moved.txt`])
    }
    const bytes = Buffer.from('old\r\nnever\ncommitted\r\n')
    await writeFile(path, bytes)
    await writeFile(join(root, 'i.ts'), 'other change\n')
    if (process.platform !== 'win32') await chmod(path, mode)
    if (state === 'intentToAdd') await runGit(root, ['add', '-N', '--', name])
    const before = await gitState()

    const { discard, undo } = await openIn('all', name)
    await discard()
    expect(await readFile(path, 'utf8').catch(() => '')).not.toContain('never')
    await undo()

    expect(await readFile(path)).toEqual(bytes)
    if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(mode)
    expect(await gitState()).toEqual(before)
    expect(await readFile(join(root, 'i.ts'), 'utf8')).toBe('other change\n')
  })

  it.each(['all', 'untracked'] as const)('keeps a file in %s when HEAD changed after it was opened', async (scope) => {
    const path = join(root, 'file.txt')
    await commitFile('file.txt', 'old\n')
    await runGit(root, ['rm', '--cached', '-q', '--', 'file.txt'])
    await writeFile(path, 'never committed\n')
    const { discard } = await openIn(scope, 'file.txt')
    await runGit(root, ['commit', '-m', 'remove'])

    await expect(discard()).rejects.toThrow('STALE_DOCUMENT')
    expect(await readFile(path, 'utf8')).toBe('never committed\n')
  })

  it.each(['tracked', 'intentToAdd'])('discards a %s file only if Undo can write its bytes again', async (state) => {
    const path = join(root, 'file.txt')
    await commitFile('i.ts', 'other\n')
    if (state === 'tracked') await commitFile('file.txt', 'one\n')
    const mixed = 'one\r\ntwo\nthree\n'
    await writeFile(path, mixed)
    if (state === 'intentToAdd') await runGit(root, ['add', '-N', '--', 'file.txt'])

    const { discard, undo } = await openIn('all', 'file.txt')
    await discard()
    expect(await readFile(path, 'utf8')).not.toBe(mixed)
    await undo()
    expect(await readFile(path, 'utf8')).toBe(mixed)

    const unknown = Buffer.from([0x6f, 0x81, 0xe9, 0x0a])
    await writeFile(path, unknown)
    await expect(discard()).rejects.toThrow('nothing was discarded')
    expect(await readFile(path)).toEqual(unknown)
  })

  it.skipIf(process.platform === 'win32')('keeps an untracked link that is still in HEAD', async () => {
    const path = join(root, 'link')
    await commitFile('i.ts', 'other\n')
    await symlink('old target', path)
    await runGit(root, ['add', '--', 'link'])
    await runGit(root, ['commit', '-m', 'link'])
    await runGit(root, ['rm', '--cached', '-q', '--', 'link'])
    await rm(path)
    await symlink('new target', path)

    const { discard } = await openIn('all', 'link')
    await expect(discard()).rejects.toThrow('Only regular files')
    expect(await readlink(path)).toBe('new target')
  })

  it.skipIf(process.platform === 'win32')('unstages the changed target of a link', async () => {
    await symlink('old target', join(root, 'link'))
    await runGit(root, ['add', '--', 'link'])
    await runGit(root, ['commit', '-m', 'initial'])
    await rm(join(root, 'link'))
    await symlink('new target', join(root, 'link'))
    await runGit(root, ['add', '--', 'link'])

    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const session = await sessions.create({
      kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'staged' },
    }, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entryId = session.entries.find((item) => item.scope === 'staged' && item.path === 'link')!.id
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.journal')))
    const [hunk] = await service.listHunks(sessionId, entryId)
    const index = await sessions.openDocument({ kind: 'gitIndex', sessionId, entryId })
    await service.apply({
      sessionId, entryId, operation: 'unstage', selections: [{ fingerprint: hunk!.fingerprint }],
      leftRevision: null, rightRevision: index.revision,
    })

    expect((await runGit(root, ['show', ':link'])).stdout).toBe('old target')
  })

  it('stages only the selected hunk and leaves the other worktree change untouched', async () => {
    const path = join(root, 'file.txt')
    const original = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`)
    await writeFile(path, `${original.join('\n')}\n`)
    await runGit(root, ['add', '--', 'file.txt'])
    await runGit(root, ['commit', '-m', 'initial'])
    const changed = [...original]
    changed[1] = 'changed near start'
    changed[20] = 'changed near end'
    await writeFile(path, `${changed.join('\n')}\n`)

    const gitProvider = new GitProvider()
    sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider })
    const source: DiffSource = {
      kind: 'git',
      repoPath: root,
      repositoryRoot: root,
      selection: { kind: 'workingTree', initialScope: 'unstaged' },
    }
    const session = await sessions.create(source, { ignoreCase: false, ignoreWhitespace: false })
    sessionId = session.sessionId
    const entry = session.entries.find((item) => item.scope === 'unstaged' && item.path === 'file.txt')
    expect(entry).toBeDefined()
    const service = new PartialApplyService(sessions, new OperationJournal(join(root, '.journal')))
    const hunks = await service.listHunks(session.sessionId, entry!.id)
    expect(hunks).toHaveLength(2)
    const worktree = await sessions.openDocument({
      kind: 'gitWorktree', sessionId: session.sessionId, entryId: entry!.id,
    })

    await service.apply({
      sessionId: session.sessionId,
      entryId: entry!.id,
      operation: 'stage',
      selections: [{ fingerprint: hunks[0]!.fingerprint }],
      leftRevision: null,
      rightRevision: worktree.revision,
    })

    const staged = (await runGit(root, ['diff', '--cached'])).stdout
    const unstaged = (await runGit(root, ['diff'])).stdout
    expect(staged).toContain('changed near start')
    expect(staged).not.toContain('changed near end')
    expect(unstaged).toContain('changed near end')
    expect(await readFile(path, 'utf8')).toContain('changed near start')
  })
})

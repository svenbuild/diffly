import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { runGit } from '../git/git-service'
import { GitProvider } from '../providers/git-provider'
import { LocalProvider } from '../providers/local-provider'
import { OperationJournal } from './operation-journal'
import { PartialApplyService } from './partial-apply-service'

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
    await expect(apply('discard')).rejects.toThrow('could not be restored')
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
    const complete = vi.spyOn(OperationJournal.prototype, 'complete').mockRejectedValueOnce(new Error('disk full'))
    await expect(apply('discard')).rejects.toThrow('disk full')
    complete.mockRestore()
    expect(await readFile(path, 'utf8')).toBe('one\n')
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

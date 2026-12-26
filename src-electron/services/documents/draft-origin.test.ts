import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import type { DocumentTarget } from '../../../src/lib/workspace-types'
import { DocumentDraftStore } from './document-draft-store'
import { draftOrigin, draftsForSource, sessionDraftOrigin } from './draft-origin'

describe('draft origin', () => {
  let root: string
  let store: DocumentDraftStore

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'diffly-origin-')))
    store = new DocumentDraftStore(join(root, 'drafts'))
    for (const name of ['A', 'B', 'C']) await mkdir(join(root, name))
  })

  afterEach(() => rm(root, { recursive: true, force: true }))

  const git = (name: string): DiffSource => ({
    kind: 'git', repoPath: join(root, name), repositoryRoot: join(root, name),
    selection: { kind: 'workingTree', initialScope: 'all' },
  })
  const folders = (left: string, right: string): DiffSource =>
    ({ kind: 'local', compareMode: 'directory', leftPath: join(root, left), rightPath: join(root, right) })
  const files = (left: string, right: string): DiffSource =>
    ({ kind: 'local', compareMode: 'file', leftPath: join(root, left, 'package.json'), rightPath: join(root, right, 'package.json') })

  let sessions = 0
  /** Like the app after a crash: every comparison has a new session id. */
  async function saveDraft(source: DiffSource | null, origin?: unknown) {
    const sessionId = `session ${sessions += 1}`
    const target: DocumentTarget = source?.kind === 'local'
      ? { kind: 'local', sessionId, entryId: source.compareMode === 'file' ? 'file' : 'src%2Fpackage.json', side: 'right' }
      : { kind: 'gitWorktree', sessionId, entryId: 'git:all::src%2Fpackage.json' }
    const summary = await store.save({
      target, contents: 'typed', selections: [], scrollTop: 0,
      originalRevision: { sha256: 'a'.repeat(64), size: 1, modifiedNs: null, gitOid: null, indexOid: null },
      format: { encoding: 'utf8', lineEnding: 'lf', hasTrailingNewline: false, mode: null },
      origin: source ? await draftOrigin(source) : origin as string[] | undefined,
    })
    return summary.id
  }
  const offered = async (source: DiffSource) =>
    (await draftsForSource(await new DocumentDraftStore(join(root, 'drafts')).list(), source)).map(({ id, place, path }) => ({ id, place, path }))

  it('tells which of two drafts of the same file name belongs to the open repository', async () => {
    const [a, b] = [await saveDraft(git('A')), await saveDraft(git('B'))]
    const own = 'src/package.json'
    expect(await offered(git('A'))).toEqual([
      { id: a, place: 'here', path: own }, { id: b, place: 'elsewhere', path: join(root, 'B', 'src', 'package.json') },
    ])
    expect(await offered(git('B'))).toEqual([
      { id: b, place: 'here', path: own }, { id: a, place: 'elsewhere', path: join(root, 'A', 'src', 'package.json') },
    ])
  })

  it.each([
    ['folders', folders, 'src/package.json', join('B', 'src', 'package.json')],
    ['two files', files, join('B', 'package.json'), join('B', 'package.json')],
  ])('keeps %s apart by both paths and their order', async (kind, pair, own, path) => {
    await saveDraft(pair('A', 'B'))
    expect(await offered(pair('A', 'B'))).toMatchObject([{ place: 'here', path: kind === 'two files' ? join(root, own) : own }])
    for (const other of [pair('A', 'C'), pair('B', 'A')]) {
      expect(await offered(other)).toMatchObject([{ place: 'elsewhere', path: join(root, path) }])
    }
  })

  it.skipIf(process.platform === 'win32')('knows a repository again through a link', async () => {
    await saveDraft(git('A'))
    await symlink(join(root, 'A'), join(root, 'link'))
    expect(await offered(git('link'))).toMatchObject([{ place: 'here' }])
  })

  it.each([[undefined], ['git'], [[]], [['git', 1]], [{ kind: 'git' }]])('offers a draft with the origin %j as unknown, after the own one', async (origin) => {
    const old = await saveDraft(null, origin)
    const own = await saveDraft(git('A'))
    expect(await offered(git('A'))).toMatchObject([{ id: own, place: 'here' }, { id: old, place: 'unknown', path: 'src/package.json' }])
  })

  it('tells GitHub sources apart', async () => {
    const pull = (repo: string, pullNumber: number): DiffSource =>
      ({ kind: 'githubPullRequest', owner: 'Owner', repo, pullNumber, url: '' })
    await saveDraft(pull('repo', 1))
    expect(await offered(pull('Repo', 1))).toMatchObject([{ place: 'here' }])
    expect(await offered(pull('repo', 2))).toMatchObject([{ place: 'elsewhere', path: 'src/package.json' }])
  })

  it('still stores the text of a comparison that is closed already', async () => {
    const closed = { getSource: () => { throw new Error('Diff session was not found.') } }
    expect(await sessionDraftOrigin(closed, { kind: 'gitWorktree', sessionId: 'gone', entryId: 'x' })).toBeUndefined()
  })
})

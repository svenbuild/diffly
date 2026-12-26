import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiffSource } from '../../../src/lib/types'
import { DiffSessionService } from '../diff/diff-session-service'
import { DocumentService } from '../documents/document-service'
import { LocalProvider } from '../providers/local-provider'
import { GitProvider } from '../providers/git-provider'
import { runGit } from '../git/git-service'
import { OperationJournal } from '../review/operation-journal'
import { PartialApplyService } from '../review/partial-apply-service'
import { parsePatchLineScopes, SearchService } from './search-service'

let cleanup: string | null = null
afterEach(async () => {
  if (cleanup) await rm(cleanup, { recursive: true, force: true })
  cleanup = null
})

describe('parsePatchLineScopes', () => {
  it('tracks added, deleted, and context line coordinates independently', () => {
    const scopes = parsePatchLineScopes([
      'diff --git a/file.ts b/file.ts',
      '@@ -10,3 +20,3 @@',
      ' context',
      '-old',
      '+new',
      ' tail',
    ].join('\n'))

    expect([...scopes.left.context]).toEqual([10, 12])
    expect([...scopes.right.context]).toEqual([20, 22])
    expect([...scopes.left.changed]).toEqual([11])
    expect([...scopes.right.changed]).toEqual([21])
  })

  it('counts changed lines that start with plus or minus signs', () => {
    const scopes = parsePatchLineScopes([
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -1,3 +1,3 @@',
      '---i',
      '-old',
      '+++i',
      '+new',
      ' tail',
    ].join('\n'))

    expect([...scopes.left.changed]).toEqual([1, 2])
    expect([...scopes.right.changed]).toEqual([1, 2])
    expect([...scopes.left.context]).toEqual([3])
    expect([...scopes.right.context]).toEqual([3])
  })

  it('previews, atomically applies, and safely undoes workspace replacements', async () => {
    cleanup = await mkdtemp(join(tmpdir(), 'diffly-replace-all-'))
    const left = join(cleanup, 'left.txt')
    const right = join(cleanup, 'right.txt')
    await writeFile(left, 'auth left\n')
    await writeFile(right, 'auth right\nauth again\n')
    const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const source: DiffSource = { kind: 'local', compareMode: 'file', leftPath: left, rightPath: right }
    const session = await sessions.create(source, { ignoreCase: false, ignoreWhitespace: false })
    const documents = new DocumentService(sessions)
    const journal = new OperationJournal(join(cleanup, 'journal'))
    const search = new SearchService(sessions, documents, journal)
    const request = {
      sessionId: session.sessionId,
      query: { text: 'auth', caseSensitive: false, wholeWord: false, regex: false, scope: 'all' as const, pathFilter: '' },
      replacement: 'login',
    }

    const preview = await search.previewReplace(request)
    const rightPreview = preview.files.find((file) => file.target.kind === 'local' && file.target.side === 'right')!
    expect(rightPreview.matchCount).toBe(2)
    const result = await search.replaceAll({
      ...request,
      documents: [{ target: rightPreview.target, expectedRevision: rightPreview.revision }],
    })
    expect(result.ok).toBe(true)
    expect(await readFile(right, 'utf8')).toBe('login right\nlogin again\n')
    expect(await readFile(left, 'utf8')).toBe('auth left\n')

    await new PartialApplyService(sessions, journal).undoLast(session.sessionId)
    expect(await readFile(right, 'utf8')).toBe('auth right\nauth again\n')
  })

  it('replaces and undoes although Git has staged the file since the preview', async () => {
    cleanup = await mkdtemp(join(tmpdir(), 'diffly-replace-staged-'))
    const root = cleanup
    const path = join(root, 'file.txt')
    await runGit(root, ['init'])
    await runGit(root, ['config', 'user.name', 'Diffly Test'])
    await runGit(root, ['config', 'user.email', 'diffly@example.test'])
    await writeFile(path, 'first\n')
    await runGit(root, ['add', '--', 'file.txt'])
    await runGit(root, ['commit', '-m', 'base'])
    await writeFile(path, 'auth\n')
    const sessions = new DiffSessionService({ localProvider: new LocalProvider(), gitProvider: new GitProvider() })
    const { sessionId } = await sessions.create(
      { kind: 'git', repoPath: root, repositoryRoot: root, selection: { kind: 'workingTree', initialScope: 'unstaged' } },
      { ignoreCase: false, ignoreWhitespace: false },
    )
    const journal = new OperationJournal(join(root, '.git', 'journal'))
    const search = new SearchService(sessions, new DocumentService(sessions), journal)
    const request = {
      sessionId, replacement: 'login',
      query: { text: 'auth', caseSensitive: false, wholeWord: false, regex: false, scope: 'all' as const, pathFilter: '' },
    }
    const { target, revision } = (await search.previewReplace(request)).files.find((file) => file.target.kind === 'gitWorktree')!
    await runGit(root, ['add', '--', 'file.txt'])
    expect((await search.replaceAll({ ...request, documents: [{ target, expectedRevision: revision }] })).ok).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('login\n')
    await new PartialApplyService(sessions, journal).undoLast(sessionId)
    expect(await readFile(path, 'utf8')).toBe('auth\n')
  })

  it('changes no file when Undo cannot keep the whole Replace All', async () => {
    cleanup = await mkdtemp(join(tmpdir(), 'diffly-replace-all-'))
    // A quote takes two bytes in the journal, so 70 files of 1 MB need more than 128 MB.
    const text = `auth\n${`${'"'.repeat(1023)}\n`.repeat(1000)}`
    const paths = []
    for (const side of ['left', 'right']) {
      await mkdir(join(cleanup, side))
      for (let index = 0; index < 35; index += 1) {
        const path = join(cleanup, side, `${index}.txt`)
        await writeFile(path, `${side} ${text}`)
        paths.push(path)
      }
    }
    const sessions = new DiffSessionService({ localProvider: new LocalProvider() })
    const { sessionId } = await sessions.create({
      kind: 'local', compareMode: 'directory', leftPath: join(cleanup, 'left'), rightPath: join(cleanup, 'right'),
    }, { ignoreCase: false, ignoreWhitespace: false })
    const search = new SearchService(sessions, new DocumentService(sessions), new OperationJournal(join(cleanup, 'journal')))
    const request = {
      sessionId,
      query: { text: 'auth', caseSensitive: false, wholeWord: false, regex: false, scope: 'all' as const, pathFilter: '' },
      replacement: 'login',
    }
    const { files } = await search.previewReplace(request)
    expect(files).toHaveLength(70)

    await expect(search.replaceAll({
      ...request, documents: files.map((file) => ({ target: file.target, expectedRevision: file.revision })),
    })).rejects.toThrow('Nothing was changed.')
    for (const path of paths) expect((await readFile(path, 'utf8')).slice(0, 12)).toContain('auth')
  }, 30_000)
})

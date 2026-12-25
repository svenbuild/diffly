import { unlink } from 'node:fs/promises'
import { createTwoFilesPatch } from 'diff'
import { installFastLineDiff } from '../../../src/lib/compare/fast-line-diff'
import { MAX_PATCH_SOURCE_LENGTH } from '../../../src/lib/compare/unified-patch'
import type { TextDiffPayload } from '../../../src/lib/types'
import type {
  ApplyPartialChangeRequest,
  DocumentTarget,
  EditableDocument,
  OperationJournalEntry,
} from '../../../src/lib/types'
import type { DiffSessionService } from '../diff/diff-session-service'
import { encodeDocument } from '../documents/document-reader'
import { createDocumentRevision, revisionsEqual, sha256 } from '../documents/document-revision'
import { runGit } from '../git/git-service'
import { parseGitStatusPorcelainV2Output } from '../git/git-status'
import { applySelectedHunks, applySelectedHunksBoth, buildSelectedPatch, parseSingleFilePatch, changedRanges } from './hunk-patch'
import { OperationJournal } from './operation-journal'

installFastLineDiff()

const GIT_OPTIONS = {
  maxStdoutBytes: 8 * 1024 * 1024,
  maxStderrBytes: 1024 * 1024,
}

interface FileUndoData {
  type: 'file'
  target: DocumentTarget
  contents: string
  format: EditableDocument['format']
  afterRevision: EditableDocument['revision']
}

interface IndexUndoData {
  type: 'index'
  repositoryRoot: string
  path: string
  before: { oid: string; mode: number } | null
  afterOid: string | null
}

interface DocumentsUndoData {
  type: 'documents'
  documents: FileUndoData[]
}

export class PartialApplyService {
  private readonly sessions: DiffSessionService
  private readonly journal: OperationJournal
  private readonly indexTurns = new Map<string, Promise<unknown>>()

  constructor(sessions: DiffSessionService, journal: OperationJournal) {
    this.sessions = sessions
    this.journal = journal
  }

  async apply(request: ApplyPartialChangeRequest) {
    const diff = await this.sessions.openEntryForSearch(request.sessionId, request.entryId)
    const patch = reviewPatch(diff.text)
    if (!patch) throw new Error('PATCH_DOES_NOT_APPLY')
    const entry = this.sessions.getProviderEntry(request.sessionId, request.entryId)
    if (entry.kind === 'localFile' || entry.kind === 'localDirectory') {
      await this.applyLocal(request, patch)
    } else if (entry.kind === 'gitWorkingTree') {
      await this.applyGit(request, patch, entry)
    } else {
      throw new Error('Partial mutations are unavailable for this source.')
    }
    await this.refresh(request.sessionId)
  }

  async listHunks(sessionId: string, entryId: string) {
    const diff = await this.sessions.openEntryForSearch(sessionId, entryId)
    const patch = reviewPatch(diff.text)
    if (!patch) return []
    return parseSingleFilePatch(patch).hunks.map((hunk, index) => ({
      index,
      header: hunk.header,
      fingerprint: hunk.fingerprint,
      changeCount: changedRanges(hunk).length,
      changes: changedRanges(hunk),
    }))
  }

  /** The files are changed already. If this fails, the reload that follows in the window shows the reason. */
  private refresh(sessionId: string) {
    return this.sessions.refresh(sessionId).catch(() => undefined)
  }

  async undoLast(sessionId: string) {
    const entry = await this.journal.latest(sessionId)
    if (!entry) throw new Error('There is no operation to undo.')
    const data = readUndoData(entry)
    if (data.type === 'documents') {
      for (const document of data.documents) {
        const current = await this.sessions.openDocument(document.target)
        if (!revisionsEqual(current.revision, document.afterRevision)) {
          throw new Error('A document changed after Replace All and cannot be undone safely.')
        }
      }
      for (const document of data.documents) {
        await this.sessions.saveDocument({
          target: document.target,
          contents: document.contents,
          expectedRevision: document.afterRevision,
          format: document.format,
        })
      }
    } else if (data.type === 'file') {
      const current = await this.sessions.openDocument(data.target)
      if (!revisionsEqual(current.revision, data.afterRevision)) {
        throw new Error('The document changed after the operation and cannot be undone safely.')
      }
      await this.sessions.saveDocument({
        target: data.target,
        contents: data.contents,
        expectedRevision: data.afterRevision,
        format: data.format,
      })
    } else {
      await this.inIndexTurn(data.repositoryRoot, async () => {
        const current = await readIndexEntry(data.repositoryRoot, data.path)
        if ((current?.oid ?? null) !== data.afterOid) {
          throw new Error('The Git index changed after the operation and cannot be undone safely.')
        }
        if (data.before) {
          await runGit(data.repositoryRoot, [
            'update-index', '--add', '--cacheinfo', data.before.mode.toString(8), data.before.oid, data.path,
          ], GIT_OPTIONS)
        } else {
          await runGit(data.repositoryRoot, ['rm', '--cached', '--force', '--ignore-unmatch', '--', data.path], GIT_OPTIONS)
        }
      })
    }
    await this.journal.remove(entry.id)
    await this.refresh(sessionId)
  }

  /**
   * The undo data is stored before `change` touches anything. That can take long,
   * so `change` checks that nothing is newer, and completes the journal entry at the end.
   */
  private async withUndo(
    request: ApplyPartialChangeRequest,
    undo: Omit<FileUndoData, 'afterRevision'> | Omit<IndexUndoData, 'afterOid'>,
    change: (journalId: string) => Promise<void>,
  ) {
    const journalId = await this.journal.start({
      kind: 'partialChange',
      sessionId: request.sessionId,
      entryId: request.entryId,
    }, undo)
    try {
      await change(journalId)
    } catch (error) {
      await this.journal.fail(journalId).catch(() => undefined)
      throw error
    }
  }

  private async applyLocal(
    request: ApplyPartialChangeRequest,
    patch: string,
  ) {
    if (!request.operation.startsWith('apply')) {
      throw new Error('Invalid local partial change operation.')
    }
    const targetSide = request.operation.endsWith('ToLeft') ? 'left' : 'right'
    const sourceSide = targetSide === 'left' ? 'right' : 'left'
    const sourceTarget: DocumentTarget = {
      kind: 'local', sessionId: request.sessionId, entryId: request.entryId, side: sourceSide,
    }
    const target: DocumentTarget = {
      kind: 'local', sessionId: request.sessionId, entryId: request.entryId, side: targetSide,
    }
    const [source, original] = await Promise.all([
      this.sessions.openDocument(sourceTarget),
      this.sessions.openDocument(target),
    ])
    assertRevision(source, sourceSide === 'left' ? request.leftRevision : request.rightRevision)
    assertRevision(original, targetSide === 'left' ? request.leftRevision : request.rightRevision)
    const contents = request.operation.startsWith('applyBoth')
      ? applySelectedHunksBoth(original.contents, patch, request.selections, targetSide)
      : applySelectedHunks(
          original.contents,
          patch,
          request.selections,
          request.operation === 'applyRightToLeft' ? 'forward' : 'reverse',
        )
    await this.saveWithUndo(request, original, contents, source)
  }

  private saveWithUndo(
    request: ApplyPartialChangeRequest,
    original: EditableDocument,
    contents: string,
    source?: EditableDocument,
  ) {
    const undo = fileUndo(original)
    return this.withUndo(request, undo, async (journalId) => {
      if (source) await this.assertUnchanged(source)
      const saved = await this.sessions.saveDocument({
        target: original.target, contents, expectedRevision: original.revision,
      })
      await this.journal.complete(journalId, { ...undo, afterRevision: saved.revision } satisfies FileUndoData)
    })
  }

  private async applyGit(
    request: ApplyPartialChangeRequest,
    patch: string,
    entry: Extract<ReturnType<DiffSessionService['getProviderEntry']>, { kind: 'gitWorkingTree' }>,
  ) {
    if (request.operation === 'discard') {
      const target: DocumentTarget = {
        kind: 'gitWorktree', sessionId: request.sessionId, entryId: request.entryId,
      }
      const original = await this.sessions.openDocument(target)
      assertRevision(original, request.rightRevision)
      if (entry.status === 'untracked') {
        await this.discardUntracked(request, patch, entry, original)
        return
      }
      assertCanWriteAgain(original)
      const contents = applySelectedHunks(original.contents, patch, request.selections, 'reverse')
      await this.saveWithUndo(request, original, contents)
      return
    }
    if (request.operation !== 'stage' && request.operation !== 'unstage') {
      throw new Error('Invalid Git partial change operation.')
    }
    if (entry.scope === 'all') {
      throw new Error('Choose Staged or Unstaged scope before applying partial Git changes.')
    }
    const right = await this.sessions.openDocument({
      kind: request.operation === 'stage' ? 'gitWorktree' : 'gitIndex',
      sessionId: request.sessionId,
      entryId: request.entryId,
    })
    assertRevision(right, request.rightRevision)
    const selectedPatch = buildSelectedPatch(patch, request.selections, request.operation === 'unstage' ? 'reverse' : 'forward')
    const before = await readIndexEntry(entry.repositoryRoot, entry.path)
    if (entry.status === 'untracked') {
      // The whole file is the change, and Git has no patch for it.
      await this.changeIndex(request, entry, before, ['add', '--', entry.path], GIT_OPTIONS, right)
      return
    }
    const args = [
      'apply',
      '--cached',
      ...(request.operation === 'unstage' ? ['--reverse'] : []),
      '--whitespace=nowarn',
      '-',
    ]
    const check = await runGit(entry.repositoryRoot, [...args.slice(0, -1), '--check', '-'], {
      ...GIT_OPTIONS,
      allowNonZeroExit: true,
      stdin: selectedPatch,
    })
    if (check.exitCode !== 0) throw new Error('PATCH_DOES_NOT_APPLY')
    await this.changeIndex(request, entry, before, args, { ...GIT_OPTIONS, stdin: selectedPatch })
  }

  private async discardUntracked(
    request: ApplyPartialChangeRequest,
    patch: string,
    entry: { repositoryRoot: string; path: string },
    original: EditableDocument,
  ) {
    // Throws if the file is not the one that the user saw.
    buildSelectedPatch(patch, request.selections, 'reverse')
    if (await readIndexEntry(entry.repositoryRoot, entry.path)) throw new Error('STALE_DOCUMENT')
    assertCanWriteAgain(original)
    const { gitOid, indexOid } = original.revision
    const undo = fileUndo(original)
    await this.withUndo(request, undo, async (journalId) => {
      await this.inIndexTurn(entry.repositoryRoot, async () => {
        if (await readRemovedHeadOid(entry.repositoryRoot, entry.path) !== gitOid) throw new Error('STALE_DOCUMENT')
        await this.assertUnchanged(original)
        await unlink(this.sessions.resolveWatchPath(original.target)!)
      })
      await this.journal.complete(journalId, {
        ...undo, afterRevision: createDocumentRevision({ bytes: new Uint8Array(), gitOid, indexOid }),
      } satisfies FileUndoData)
    })
  }

  private async assertUnchanged(document: EditableDocument) {
    assertRevision(await this.sessions.openDocument(document.target), document.revision)
  }

  /** Two quick clicks must not both pass the check before one of them changes the index. */
  private inIndexTurn<T>(repositoryRoot: string, operation: () => Promise<T>) {
    const result = (this.indexTurns.get(repositoryRoot) ?? Promise.resolve()).then(operation)
    this.indexTurns.set(repositoryRoot, result.catch(() => undefined))
    return result
  }

  private changeIndex(
    request: ApplyPartialChangeRequest,
    { repositoryRoot, path }: { repositoryRoot: string; path: string },
    before: IndexUndoData['before'],
    args: string[],
    options: Parameters<typeof runGit>[2],
    added?: EditableDocument,
  ) {
    const undo = { type: 'index' as const, repositoryRoot, path, before }
    return this.withUndo(request, undo, async (journalId) => {
      const after = await this.inIndexTurn(repositoryRoot, async () => {
        if (added) await this.assertUnchanged(added)
        const current = await readIndexEntry(repositoryRoot, path)
        if (current?.oid !== before?.oid || current?.mode !== before?.mode) throw new Error('STALE_DOCUMENT')
        await runGit(repositoryRoot, args, options)
        return readIndexEntry(repositoryRoot, path)
      })
      await this.journal.complete(journalId, { ...undo, afterOid: after?.oid ?? null } satisfies IndexUndoData)
    })
  }
}

function fileUndo({ target, contents, format }: EditableDocument) {
  return { type: 'file' as const, target, contents, format }
}

function canWriteAgain(document: EditableDocument) {
  try {
    return sha256(encodeDocument(document.contents, document.format)) === document.revision.sha256
  } catch {
    return false
  }
}

function assertCanWriteAgain(document: EditableDocument) {
  if (!canWriteAgain(document)) {
    throw new Error('This file has characters that Undo cannot write back exactly, so nothing was discarded.')
  }
}

function assertRevision(document: EditableDocument, expected: EditableDocument['revision'] | null) {
  if (!expected || !revisionsEqual(document.revision, expected)) {
    throw new Error('STALE_DOCUMENT')
  }
}

async function readIndexEntry(repositoryRoot: string, path: string) {
  const result = await runGit(repositoryRoot, ['ls-files', '--stage', '-z', '--', path], GIT_OPTIONS)
  for (const record of result.stdout.split('\0').filter(Boolean)) {
    const match = /^(\d{6}) ([0-9a-f]{40}) 0\t([\s\S]+)$/i.exec(record)
    if (match?.[3] === path) return { mode: Number.parseInt(match[1], 8), oid: match[2] }
  }
  return null
}

/** The version in HEAD of a file that is not in the index. */
async function readRemovedHeadOid(repositoryRoot: string, path: string) {
  const { stdout } = await runGit(repositoryRoot, [
    '--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=no', '--', path,
  ], GIT_OPTIONS)
  for (const entry of parseGitStatusPorcelainV2Output(stdout).entries) {
    if (entry.kind === 'changed' && (entry.oldPath ?? entry.path) === path) return entry.headOid
  }
  return null
}

function readUndoData(entry: OperationJournalEntry): FileUndoData | IndexUndoData | DocumentsUndoData {
  if (
    typeof entry.payload !== 'object' || entry.payload === null ||
    !('state' in entry.payload) || entry.payload.state !== 'complete' ||
    !('data' in entry.payload) || typeof entry.payload.data !== 'object' || entry.payload.data === null ||
    !('type' in entry.payload.data) ||
    (entry.payload.data.type !== 'file' && entry.payload.data.type !== 'index' && entry.payload.data.type !== 'documents')
  ) {
    throw new Error('Operation journal entry is invalid.')
  }
  return entry.payload.data as FileUndoData | IndexUndoData | DocumentsUndoData
}
function reviewPatch(text: TextDiffPayload | null | undefined) {
  if (!text) return null
  if (text.patchText) return text.patchText
  if (text.leftText === text.rightText) return null
  if (text.leftText.length + text.rightText.length > MAX_PATCH_SOURCE_LENGTH) return null
  const patch = createTwoFilesPatch('left', 'right', text.leftText, text.rightText, undefined, undefined, { timeout: 1000 })
  if (!patch) throw new Error('This comparison is too complex for safe partial changes. Use the file editor instead.')
  return patch
}

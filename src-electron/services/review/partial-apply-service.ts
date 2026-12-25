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

  constructor(sessions: DiffSessionService, journal: OperationJournal) {
    this.sessions = sessions
    this.journal = journal
  }

  async apply(request: ApplyPartialChangeRequest) {
    const diff = await this.sessions.openEntryForSearch(request.sessionId, request.entryId)
    const patch = reviewPatch(diff.text)
    if (!patch) throw new Error('PATCH_DOES_NOT_APPLY')
    const entry = this.sessions.getProviderEntry(request.sessionId, request.entryId)
    const journalId = await this.journal.start({
      kind: 'partialChange',
      sessionId: request.sessionId,
      entryId: request.entryId,
    })
    try {
      if (entry.kind === 'localFile' || entry.kind === 'localDirectory') {
        await this.applyLocal(request, patch, journalId)
      } else if (entry.kind === 'gitWorkingTree') {
        await this.applyGit(request, patch, entry, journalId)
      } else {
        throw new Error('Partial mutations are unavailable for this source.')
      }
      return await this.sessions.refresh(request.sessionId)
    } catch (error) {
      await this.journal.fail(journalId).catch(() => undefined)
      throw error
    }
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
    }
    await this.journal.remove(entry.id)
    return this.sessions.refresh(sessionId)
  }

  private async applyLocal(
    request: ApplyPartialChangeRequest,
    patch: string,
    journalId: string,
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
    const saved = await this.sessions.saveDocument({
      target,
      contents,
      expectedRevision: original.revision,
    })
    await this.journal.complete(journalId, {
      type: 'file',
      target,
      contents: original.contents,
      format: original.format,
      afterRevision: saved.revision,
    } satisfies FileUndoData)
  }

  private async applyGit(
    request: ApplyPartialChangeRequest,
    patch: string,
    entry: Extract<ReturnType<DiffSessionService['getProviderEntry']>, { kind: 'gitWorkingTree' }>,
    journalId: string,
  ) {
    if (request.operation === 'discard') {
      const target: DocumentTarget = {
        kind: 'gitWorktree', sessionId: request.sessionId, entryId: request.entryId,
      }
      const original = await this.sessions.openDocument(target)
      assertRevision(original, request.rightRevision)
      if (entry.status === 'untracked') {
        await this.discardUntracked(request, patch, entry, original, journalId)
        return
      }
      const contents = applySelectedHunks(original.contents, patch, request.selections, 'reverse')
      const saved = await this.sessions.saveDocument({ target, contents, expectedRevision: original.revision })
      await this.journal.complete(journalId, {
        type: 'file', target, contents: original.contents, format: original.format, afterRevision: saved.revision,
      } satisfies FileUndoData)
      return
    }
    if (request.operation !== 'stage' && request.operation !== 'unstage') {
      throw new Error('Invalid Git partial change operation.')
    }
    if (entry.scope === 'all') {
      throw new Error('Choose Staged or Unstaged scope before applying partial Git changes.')
    }
    if (request.operation === 'stage') {
      const right: DocumentTarget = {
        kind: 'gitWorktree', sessionId: request.sessionId, entryId: request.entryId,
      }
      assertRevision(await this.sessions.openDocument(right), request.rightRevision)
    } else {
      const right: DocumentTarget = {
        kind: 'gitIndex', sessionId: request.sessionId, entryId: request.entryId,
      }
      assertRevision(await this.sessions.openDocument(right), request.rightRevision)
    }
    const selectedPatch = buildSelectedPatch(patch, request.selections, request.operation === 'unstage' ? 'reverse' : 'forward')
    const before = await readIndexEntry(entry.repositoryRoot, entry.path)
    if (entry.status === 'untracked') {
      // The whole file is the change, and Git has no patch for it.
      await runGit(entry.repositoryRoot, ['add', '--', entry.path], GIT_OPTIONS)
      await this.completeIndexChange(journalId, entry, before)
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
    await runGit(entry.repositoryRoot, args, { ...GIT_OPTIONS, stdin: selectedPatch })
    await this.completeIndexChange(journalId, entry, before)
  }

  private async discardUntracked(
    request: ApplyPartialChangeRequest,
    patch: string,
    entry: { repositoryRoot: string; path: string },
    original: EditableDocument,
    journalId: string,
  ) {
    // Throws if the file is not the one that the user saw.
    buildSelectedPatch(patch, request.selections, 'reverse')
    if (await readIndexEntry(entry.repositoryRoot, entry.path)) throw new Error('STALE_DOCUMENT')
    if (!canWriteAgain(original)) {
      throw new Error('This file could not be restored exactly by Undo. Delete it outside Diffly instead.')
    }
    const { gitOid, indexOid } = original.revision
    // Before the file goes, so that it is never lost without undo data.
    await this.journal.complete(journalId, {
      type: 'file', target: original.target, contents: original.contents, format: original.format,
      afterRevision: createDocumentRevision({ bytes: new Uint8Array(), gitOid, indexOid }),
    } satisfies FileUndoData)
    // Another program can have saved the file meanwhile.
    assertRevision(await this.sessions.openDocument(original.target), original.revision)
    await unlink(this.sessions.resolveWatchPath(original.target)!)
  }

  private async completeIndexChange(
    journalId: string,
    entry: { repositoryRoot: string; path: string },
    before: IndexUndoData['before'],
  ) {
    const after = await readIndexEntry(entry.repositoryRoot, entry.path)
    await this.journal.complete(journalId, {
      type: 'index',
      repositoryRoot: entry.repositoryRoot,
      path: entry.path,
      before,
      afterOid: after?.oid ?? null,
    } satisfies IndexUndoData)
  }
}


function canWriteAgain(document: EditableDocument) {
  try {
    return sha256(encodeDocument(document.contents, document.format)) === document.revision.sha256
  } catch {
    return false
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

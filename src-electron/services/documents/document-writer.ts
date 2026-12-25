import { randomBytes } from 'node:crypto'
import { chmod, lstat, open, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  DocumentFormat,
  DocumentRevision,
} from '../../../src/lib/workspace-types'
import { replaceFile } from '../atomic-file'
import { detectLineEnding, encodeDocument, hasMixedLineEndings, hasTrailingNewline, readLocalDocument } from './document-reader'
import { revisionsEqual, sha256 } from './document-revision'

export class StaleDocumentError extends Error {
  readonly currentRevision: DocumentRevision

  constructor(currentRevision: DocumentRevision) {
    super('The document changed outside Diffly.')
    this.currentRevision = currentRevision
  }
}

function formatForSaving(
  original: DocumentFormat,
  requested: Partial<DocumentFormat> | undefined,
  contents: string,
): DocumentFormat {
  return {
    ...original,
    ...requested,
    hasTrailingNewline: requested?.hasTrailingNewline ?? hasTrailingNewline(contents),
  }
}

/** The bytes to save. A file with mixed line endings keeps them, also when an edit leaves only one kind. */
export function encodeForSaving(
  original: { contents: string; format: DocumentFormat },
  requested: Partial<DocumentFormat> | undefined,
  contents: string,
) {
  const format = formatForSaving(original.format, requested, contents)
  const keepLineEndings = hasMixedLineEndings(original.contents) || hasMixedLineEndings(contents)
  if (keepLineEndings) format.lineEnding = detectLineEnding(contents)
  return { format, bytes: encodeDocument(contents, format, keepLineEndings) }
}

export async function writeLocalDocument(input: {
  path: string
  target: Parameters<typeof readLocalDocument>[0]['target']
  displayPath?: string
  contents: string
  expectedRevision: DocumentRevision
  originalFormat: DocumentFormat
  format?: Partial<Pick<DocumentFormat, 'encoding' | 'lineEnding' | 'hasTrailingNewline'>>
  overwrite?: boolean
  gitOid?: string | null
  indexOid?: string | null
}) {
  const current = await readLocalDocument({
    path: input.path,
    target: input.target,
    displayPath: input.displayPath,
    gitOid: input.gitOid,
    indexOid: input.indexOid,
  })
  if (!input.overwrite && !revisionsEqual(current.revision, input.expectedRevision)) {
    throw new StaleDocumentError(current.revision)
  }

  const { format, bytes } = encodeForSaving(
    { contents: current.contents, format: input.originalFormat }, input.format, input.contents,
  )
  const tempPath = join(
    dirname(input.path),
    `.diffly-save-${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
  )
  let handle: Awaited<ReturnType<typeof open>> | null = null

  try {
    // A file that is written again after it was deleted gets its old mode.
    const mode = current.format.mode ?? format.mode
    handle = await open(tempPath, 'wx', mode ?? 0o666)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = null
    if (mode !== null) {
      await chmod(tempPath, mode)
    }
    await replaceFile(tempPath, input.path)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }

  const saved = await readLocalDocument({
    path: input.path,
    target: input.target,
    displayPath: input.displayPath,
    gitOid: input.gitOid,
    indexOid: input.indexOid,
  })
  // Another program overwrote the file at once, so the text is not saved.
  if (saved.revision.sha256 !== sha256(bytes)) throw new StaleDocumentError(saved.revision)
  saved.format = { ...saved.format, ...format }
  return saved
}

export async function assertRegularNonSymlink(path: string) {
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('Only regular files can be saved.')
  }
}

export async function writeDocumentAs(path: string, contents: string, format: DocumentFormat) {
  const bytes = encodeDocument(contents, format)
  const tempPath = join(dirname(path), `.diffly-export-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tempPath, 'wx', format.mode ?? 0o666)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = null
    if (format.mode !== null) await chmod(tempPath, format.mode)
    await replaceFile(tempPath, path)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
  const saved = await readLocalDocument({
    path,
    target: { kind: 'scratch', sourceSessionId: 'export', sourceEntryId: 'export', sourceSide: 'right' },
  })
  if (saved.revision.sha256 !== sha256(bytes)) throw new StaleDocumentError(saved.revision)
  return saved
}

import type { BigIntStats } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type {
  DocumentEncoding,
  DocumentFormat,
  DocumentTarget,
  EditableDocument,
} from '../../../src/lib/workspace-types'
import { readFileContents } from '../file-contents-cache'
import { createDocumentRevision, documentCacheKey } from './document-revision'
import { isNotFound } from '../type-guards'

export const MAX_EDITABLE_DOCUMENT_BYTES = 64 * 1024 * 1024

export class UnsupportedDocumentEncodingError extends Error {}

/** For a link, a folder or a submodule. */
export class NotARegularFileError extends Error {
  constructor() {
    super('Only regular files can be opened for editing.')
  }
}

export async function readLocalDocument(input: {
  path: string
  target: DocumentTarget
  displayPath?: string
  gitOid?: string | null
  indexOid?: string | null
}): Promise<EditableDocument> {
  const info = await statLocalDocument(input.path)
  if (!info) return missingLocalDocument(input)

  const bytes = await readFile(input.path)
  const decoded = decodeDocument(bytes)
  const revision = createDocumentRevision({
    bytes,
    modifiedNs: info.mtimeNs,
    gitOid: input.gitOid,
    indexOid: input.indexOid,
  })
  const displayPath = input.displayPath ?? input.path

  return {
    target: input.target,
    name: basename(displayPath),
    displayPath,
    contents: decoded.contents,
    revision,
    format: {
      encoding: decoded.encoding,
      lineEnding: detectLineEnding(decoded.contents),
      hasTrailingNewline: hasTrailingNewline(decoded.contents),
      mode: Number(info.mode & BigInt(0o7777)),
    },
    readOnly: false,
    cacheKey: documentCacheKey(documentTargetIdentity(input.target), revision),
  }
}

/** The contents readLocalDocument would return, without its revision. */
export async function readLocalDocumentText(path: string) {
  const info = await statLocalDocument(path)
  return info ? decodeDocument(await readFileContents(path, info)).contents : ''
}

/** Returns null for a missing file and rejects anything that is not an editable file. */
async function statLocalDocument(path: string) {
  let info: BigIntStats
  try {
    info = await lstat(path, { bigint: true })
  } catch (error) {
    // ENOTDIR: a file stands in the place of its folder.
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new NotARegularFileError()
  }
  if (info.size > BigInt(MAX_EDITABLE_DOCUMENT_BYTES)) {
    throw new Error('The document is too large to edit safely.')
  }
  return info
}

function missingLocalDocument(input: Parameters<typeof readLocalDocument>[0]): EditableDocument {
  const bytes = new Uint8Array()
  const revision = createDocumentRevision({
    bytes,
    modifiedNs: null,
    gitOid: input.gitOid,
    indexOid: input.indexOid,
  })
  const displayPath = input.displayPath ?? input.path
  return {
    target: input.target,
    name: basename(displayPath),
    displayPath,
    contents: '',
    revision,
    format: { encoding: 'utf8', lineEnding: 'lf', hasTrailingNewline: false, mode: null },
    readOnly: false,
    cacheKey: documentCacheKey(documentTargetIdentity(input.target), revision),
  }
}

export function readMemoryDocument(input: {
  bytes: Uint8Array
  target: DocumentTarget
  displayPath: string
  readOnly: boolean
  gitOid?: string | null
  indexOid?: string | null
  mode?: number | null
}): EditableDocument {
  if (input.bytes.byteLength > MAX_EDITABLE_DOCUMENT_BYTES) {
    throw new Error('The document is too large to edit safely.')
  }
  const decoded = decodeDocument(input.bytes)
  const revision = createDocumentRevision({
    bytes: input.bytes,
    gitOid: input.gitOid,
    indexOid: input.indexOid,
  })

  return {
    target: input.target,
    name: basename(input.displayPath),
    displayPath: input.displayPath,
    contents: decoded.contents,
    revision,
    format: {
      encoding: decoded.encoding,
      lineEnding: detectLineEnding(decoded.contents),
      hasTrailingNewline: hasTrailingNewline(decoded.contents),
      mode: input.mode ?? null,
    },
    readOnly: input.readOnly,
    cacheKey: documentCacheKey(documentTargetIdentity(input.target), revision),
  }
}

export function decodeDocument(bytes: Uint8Array): {
  contents: string
  encoding: DocumentEncoding
} {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      contents: decodeUtf8(bytes.subarray(3)),
      encoding: 'utf8-bom',
    }
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      contents: decodeUtf16Le(bytes.subarray(2)),
      encoding: 'utf16le',
    }
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = bytes.subarray(2)
    const swapped = new Uint8Array(body.byteLength)
    for (let index = 0; index < body.byteLength; index += 2) {
      swapped[index] = body[index + 1] ?? 0
      swapped[index + 1] = body[index] ?? 0
    }
    return {
      contents: decodeUtf16Le(swapped),
      encoding: 'utf16be',
    }
  }

  try {
    return {
      contents: decodeUtf8(bytes),
      encoding: 'utf8',
    }
  } catch {
    return {
      contents: Buffer.from(bytes).toString('latin1').replace(/[\u0080-\u009f]/g, character =>
        String.fromCodePoint(WINDOWS_1252_FORWARD.get(character.charCodeAt(0)) ?? character.charCodeAt(0)),
      ),
      encoding: 'windows1252',
    }
  }
}

export function encodeDocument(
  contents: string,
  format: DocumentFormat,
  keepLineEndings = hasMixedLineEndings(contents),
): Uint8Array {
  const text = setTrailingNewline(contents, format.hasTrailingNewline)
  const normalized = keepLineEndings ? text : normalizeLineEndings(text, format.lineEnding)

  switch (format.encoding) {
    case 'utf8':
      return Buffer.from(normalized, 'utf8')
    case 'utf8-bom':
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(normalized, 'utf8')])
    case 'utf16le':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(normalized, 'utf16le')])
    case 'utf16be': {
      const littleEndian = Buffer.from(normalized, 'utf16le')
      for (let index = 0; index < littleEndian.byteLength; index += 2) {
        const first = littleEndian[index]
        littleEndian[index] = littleEndian[index + 1] ?? 0
        littleEndian[index + 1] = first
      }
      return Buffer.concat([Buffer.from([0xfe, 0xff]), littleEndian])
    }
    case 'windows1252':
      return encodeSingleByte(normalized, WINDOWS_1252_REVERSE, 'Windows-1252')
    case 'latin1':
      return encodeSingleByte(normalized, null, 'ISO-8859-1')
  }
}

const WINDOWS_1252_REVERSE = new Map<number, number>([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
  [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
  [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
  [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
  [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
  [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
])

const WINDOWS_1252_FORWARD = new Map(
  [...WINDOWS_1252_REVERSE].map(([codePoint, byte]) => [byte, codePoint]),
)

function encodeSingleByte(
  contents: string,
  extended: Map<number, number> | null,
  label: string,
) {
  const bytes: number[] = []
  for (const character of contents) {
    const codePoint = character.codePointAt(0)!
    const mapped = extended?.get(codePoint)
    if (mapped !== undefined) {
      bytes.push(mapped)
      continue
    }
    const directlyRepresentable = extended
      ? codePoint <= 0x7f || (codePoint >= 0xa0 && codePoint <= 0xff)
      : codePoint <= 0xff
    if (!directlyRepresentable) {
      throw new UnsupportedDocumentEncodingError(`${label} cannot represent U+${codePoint.toString(16).toUpperCase()}.`)
    }
    bytes.push(codePoint)
  }
  return Uint8Array.from(bytes)
}

export function detectLineEnding(contents: string): DocumentFormat['lineEnding'] {
  let lf = 0
  let crlf = 0
  let cr = 0
  for (let index = 0; index < contents.length; index += 1) {
    if (contents[index] === '\r') {
      if (contents[index + 1] === '\n') {
        crlf += 1
        index += 1
      } else {
        cr += 1
      }
    } else if (contents[index] === '\n') {
      lf += 1
    }
  }
  if (crlf >= lf && crlf >= cr && crlf > 0) return 'crlf'
  if (cr > lf && cr > 0) return 'cr'
  return 'lf'
}

export function hasMixedLineEndings(contents: string) {
  const first = /\r\n|\r|\n/.exec(contents)?.[0]
  if (!first) return false
  return (first === '\r\n' ? /(?<!\r)\n|\r(?!\n)/ : first === '\n' ? /\r/ : /\n/).test(contents)
}

export function hasTrailingNewline(contents: string) {
  return contents.endsWith('\n') || contents.endsWith('\r')
}

function decodeUtf8(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function decodeUtf16Le(bytes: Uint8Array) {
  if (bytes.byteLength % 2 !== 0) {
    throw new UnsupportedDocumentEncodingError('The UTF-16 document has an incomplete code unit.')
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf16le')
}

function normalizeLineEndings(contents: string, lineEnding: DocumentFormat['lineEnding']) {
  const newline = lineEnding === 'crlf' ? '\r\n' : lineEnding === 'cr' ? '\r' : '\n'
  return contents.replace(/\r\n|\r|\n/g, newline)
}

function setTrailingNewline(contents: string, desired: boolean) {
  if (desired) {
    return hasTrailingNewline(contents) ? contents : `${contents}\n`
  }
  return contents.replace(/(?:\r\n|\r|\n)+$/g, '')
}

export function documentTargetIdentity(target: DocumentTarget) {
  switch (target.kind) {
    case 'local':
      return `local:${target.sessionId}:${target.entryId}:${target.side}`
    case 'gitWorktree':
      return `worktree:${target.sessionId}:${target.entryId}`
    case 'gitIndex':
      return `index:${target.sessionId}:${target.entryId}`
    case 'scratch':
      return `scratch:${target.sourceSessionId}:${target.sourceEntryId}:${target.sourceSide}`
  }
}

import { createHash } from 'node:crypto'
import type { DocumentRevision, DocumentTarget } from '../../../src/lib/workspace-types'

export function sha256(bytes: Uint8Array | string) {
  return createHash('sha256').update(bytes).digest('hex')
}

export function createDocumentRevision(input: {
  bytes: Uint8Array
  modifiedNs?: bigint | string | null
  gitOid?: string | null
  indexOid?: string | null
}): DocumentRevision {
  return {
    sha256: sha256(input.bytes),
    size: input.bytes.byteLength,
    modifiedNs: input.modifiedNs === undefined || input.modifiedNs === null
      ? null
      : String(input.modifiedNs),
    gitOid: input.gitOid ?? null,
    indexOid: input.indexOid ?? null,
  }
}

/**
 * Whether the file has the same bytes. Since then Git can have staged or committed it, and another program
 * can have written the same text again, for example with stash and pop. Without a time stamp it does not exist.
 */
export function isSameFile(left: DocumentRevision, right: DocumentRevision) {
  return left.sha256 === right.sha256 && left.size === right.size &&
    (left.modifiedNs === null) === (right.modifiedNs === null)
}

export function revisionsEqual(left: DocumentRevision, right: DocumentRevision) {
  return (
    isSameFile(left, right) &&
    left.gitOid === right.gitOid &&
    left.indexOid === right.indexOid
  )
}

/** Whether nobody changed the document. The staged version of a file is also changed by a commit. */
export function isUntouched(target: DocumentTarget, left: DocumentRevision, right: DocumentRevision) {
  return target.kind === 'gitIndex' ? revisionsEqual(left, right) : isSameFile(left, right)
}

export function documentCacheKey(identity: string, revision: DocumentRevision) {
  return [identity, revision.sha256, revision.size, revision.modifiedNs ?? '', revision.gitOid ?? '', revision.indexOid ?? ''].join('\u0000')
}

import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DiffSource } from '../../../src/lib/types'
import type { DocumentTarget, DraftOrigin, DraftSummary, RecoveredDraft } from '../../../src/lib/workspace-types'
import { documentTargetSessionId, type DiffSessionService } from '../diff/diff-session-service'

const origins = new WeakMap<DiffSource, Promise<DraftOrigin>>()

/** Read once per comparison, so that saving a draft does not depend on the disk of the compared files. */
export function draftOrigin(source: DiffSource): Promise<DraftOrigin> {
  const origin = origins.get(source) ?? readOrigin(source)
  origins.set(source, origin)
  return origin
}

/** Undefined when the comparison is closed already: its text is still worth a draft. */
export async function sessionDraftOrigin(sessions: Pick<DiffSessionService, 'getSource'>, target: DocumentTarget) {
  try {
    return await draftOrigin(sessions.getSource(documentTargetSessionId(target)))
  } catch {
    return undefined
  }
}

async function readOrigin(source: DiffSource): Promise<DraftOrigin> {
  if (source.kind === 'git') return ['git', await realPath(source.repositoryRoot)]
  if (source.kind === 'local') return [source.compareMode, await realPath(source.leftPath), await realPath(source.rightPath)]
  const repository = `${source.owner}/${source.repo}`.toLowerCase()
  switch (source.kind) {
    case 'githubPullRequest': return ['github', `${repository}#${source.pullNumber}`]
    case 'githubCompare': return ['github', `${repository} ${source.baseRef}${source.notation === 'twoDot' ? '..' : '...'}${source.headRef}`]
    case 'githubCommit': return ['github', `${repository}@${source.commitRef.toLowerCase()}`]
  }
}

/** The path as it is on disk, without links and with its real upper and lower case. */
function realPath(path: string) {
  return realpath(path).catch(() => resolve(path))
}

/** Every draft, the ones of this comparison first. */
export async function draftsForSource(drafts: DraftSummary[], source: DiffSource): Promise<RecoveredDraft[]> {
  const here = JSON.stringify(await draftOrigin(source))
  return drafts.map(({ origin, ...draft }): RecoveredDraft => {
    if (!isOrigin(origin)) return { ...draft, path: targetPath(draft.target), place: 'unknown' }
    const place = JSON.stringify(origin) === here ? 'here' : 'elsewhere'
    // The entry of two single files has no name of its own.
    const path = place === 'here' && origin[0] !== 'file' ? targetPath(draft.target) : fullPath(origin, draft.target)
    return { ...draft, origin, path, place }
  }).sort((left, right) => Number(right.place === 'here') - Number(left.place === 'here'))
}

function isOrigin(value: unknown): value is DraftOrigin {
  return Array.isArray(value) && value.length > 1 && value.every((part) => typeof part === 'string')
}

function fullPath([kind, left = '', right = left]: DraftOrigin, target: DocumentTarget) {
  if (kind === 'github') return targetPath(target)
  const side = target.kind === 'scratch' ? target.sourceSide : target.kind === 'local' ? target.side : 'left'
  const root = side === 'right' ? right : left
  return kind === 'file' ? root : join(root, targetPath(target))
}

/** Entry ids end with the encoded path of the file. */
function targetPath(target: DocumentTarget) {
  const entryId = target.kind === 'scratch' ? target.sourceEntryId : target.entryId
  const encoded = entryId.slice(entryId.lastIndexOf(':') + 1)
  try {
    return decodeURIComponent(encoded)
  } catch {
    return encoded
  }
}

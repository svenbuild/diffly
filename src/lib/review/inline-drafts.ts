import type { AnnotationSide, DiffLineAnnotation, LineAnnotation } from '@pierre/diffs'
import { listReviewDrafts } from '../api'
import { findOpenDraft } from '../compare/comment-drafts'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import type { ReviewCommentDraft } from '../review-types'
import { reviewThreadController } from './thread-controller'

type Annotation = DiffLineAnnotation<DifflyCommentAnnotation>

/** Stores the text of the box beside a line, so that a reload or a restart can bring it back. */
export function saveInlineDraft(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>) {
  const { sessionId, threadId, replyDraft = '' } = annotation.metadata
  const text = threadId ? replyDraft : annotation.metadata.text
  const key = draftKey(annotation)
  if (!sessionId || !key) return
  if (text.trim()) reviewThreadController.saveDraft(key, text, sessionId)
  else reviewThreadController.dropDraft(sessionId, key)
}

export function dropInlineDraft(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>) {
  const { sessionId } = annotation.metadata
  const key = draftKey(annotation)
  if (sessionId && key) reviewThreadController.dropDraft(sessionId, key)
}

export function sendInlineComment(
  annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>,
  send: () => void | Promise<void>,
) {
  return reviewThreadController.whileSending(async () => {
    // Before the comments load again, or the sent text would come back with them.
    dropInlineDraft(annotation)
    try {
      await send()
    } catch (error) {
      saveInlineDraft(annotation)
      throw error
    }
  })
}

export function sendInlineReply<T>(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>, send: () => Promise<T>) {
  return reviewThreadController.whileSending(async () => {
    const result = await send()
    dropInlineDraft(annotation)
    return result
  })
}

/** Drafts that cannot be read must not hide the comments and buttons that load with them. */
export async function loadInlineDrafts(sessionId: string, onError: (message: string) => void = () => {}) {
  await reviewThreadController.flushDrafts()
  return listReviewDrafts(sessionId).catch((error: unknown) => {
    onError(error instanceof Error ? error.message : 'Unable to load comment drafts.')
    return []
  })
}

/** After a reload everything on screen belongs to the new session, also in files that are not loaded again. */
export function moveToSession(annotations: Annotation[], sessionId: string | null) {
  if (!sessionId) return
  for (const { metadata } of annotations) {
    if (metadata.draft || metadata.threadId) metadata.sessionId = sessionId
  }
}

/** The open boxes of a file, together with the stored ones that are not open yet. */
export function withStoredDrafts(open: Annotation[], stored: ReviewCommentDraft[], sessionId: string, entryId: string) {
  // Another Git tab has another entry for the same file.
  for (const { metadata } of open) Object.assign(metadata, { sessionId, entryId })
  const restored = stored.flatMap(({ key, body }) => {
    const [, side, line, id] = /^inline:(additions|deletions):(\d+):([\s\S]+)$/.exec(key) ?? []
    if (id !== fileOf(entryId) || reviewThreadController.isDropped(sessionId, key) || findOpenDraft(open, side as AnnotationSide, Number(line))) return []
    return [{
      side: side as AnnotationSide,
      lineNumber: Number(line),
      metadata: { id: key, text: body, draft: true, restored: true, sessionId, entryId },
    }]
  })
  return [...open, ...restored]
}

/** Not the key of the reply in the list of comments: sending one must not touch the other. */
export const inlineReplyKey = (threadId: string) => `inline-reply:${threadId}`

function draftKey(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>) {
  const { entryId, threadId } = annotation.metadata
  if (threadId) return inlineReplyKey(threadId)
  return entryId && 'side' in annotation ? `inline:${annotation.side}:${annotation.lineNumber}:${fileOf(entryId)}` : null
}

/** A comment belongs to the file, not to the Git tab where it was typed. Only some tabs know the old path of a renamed file. */
function fileOf(entryId: string) {
  return entryId.replace(/^git:(all|staged|unstaged|untracked):[^:]*:/, 'git:')
}

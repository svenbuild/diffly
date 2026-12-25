import type { AnnotationSide, DiffLineAnnotation, LineAnnotation } from '@pierre/diffs'
import { listReviewDrafts } from '../api'
import { findOpenDraft } from '../compare/comment-drafts'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import type { ReviewCommentDraft } from '../review-types'
import { reviewThreadController } from './thread-controller'

type Annotation = DiffLineAnnotation<DifflyCommentAnnotation>

/** Stores the text of the box beside a line, so that a reload or a restart can bring it back. */
export function saveInlineDraft(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>) {
  const { sessionId, text } = annotation.metadata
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

export async function loadInlineDrafts(sessionId: string) {
  await reviewThreadController.flushDrafts()
  return listReviewDrafts(sessionId)
}

/** The open boxes of a file, together with the stored ones that are not open yet. */
export function withStoredDrafts(open: Annotation[], stored: ReviewCommentDraft[], sessionId: string, entryId: string) {
  // After a reload they belong to the new session.
  for (const { metadata } of open) Object.assign(metadata, { sessionId, entryId })
  const restored = stored.flatMap(({ key, body }) => {
    const [, side, line, id] = /^inline:(additions|deletions):(\d+):([\s\S]+)$/.exec(key) ?? []
    if (id !== entryId || reviewThreadController.isDropped(sessionId, key) || findOpenDraft(open, side as AnnotationSide, Number(line))) return []
    return [{
      side: side as AnnotationSide,
      lineNumber: Number(line),
      metadata: { id: key, text: body, draft: true, sessionId, entryId },
    }]
  })
  return [...open, ...restored]
}

function draftKey(annotation: Annotation | LineAnnotation<DifflyCommentAnnotation>) {
  const { entryId } = annotation.metadata
  return entryId && 'side' in annotation ? `inline:${annotation.side}:${annotation.lineNumber}:${entryId}` : null
}

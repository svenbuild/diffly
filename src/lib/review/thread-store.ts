import { derived, writable } from 'svelte/store'
import type { ReviewAuthor, ReviewCommentDraft, ReviewThread } from '../review-types'

export type ReviewThreadFilter = 'open' | 'resolved' | 'outdated' | 'all'

export interface ReviewThreadState {
  sessionId: string | null
  entryId: string | null
  threads: ReviewThread[]
  filter: ReviewThreadFilter
  selectedThreadId: string | null
  loading: boolean
  saving: boolean
  error: string | null
  author: ReviewAuthor
  drafts: Map<string, ReviewCommentDraft>
}

const initialState: ReviewThreadState = {
  sessionId: null,
  entryId: null,
  threads: [],
  filter: 'open',
  selectedThreadId: null,
  loading: false,
  saving: false,
  error: null,
  author: { id: 'local-reviewer', name: 'Local reviewer', avatar: null },
  drafts: new Map(),
}

export const reviewThreads = writable<ReviewThreadState>(initialState)

export const replyKey = (threadId: string) => `reply:${threadId}`

/** Not the key of the reply in the list of comments: sending one must not touch the other. */
export const inlineReplyKey = (threadId: string) => `inline-reply:${threadId}`

export const visibleReviewThreads = derived(reviewThreads, ($state) =>
  $state.filter === 'all'
    ? $state.threads
    : $state.threads.filter((thread) => thread.state === $state.filter ||
      // Its box beside the line is gone, so a started reply must be easy to find.
      ($state.filter === 'open' && thread.state === 'outdated' &&
        [replyKey(thread.id), inlineReplyKey(thread.id)].some((key) => $state.drafts.has(key)))),
)

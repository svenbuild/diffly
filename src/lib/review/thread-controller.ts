import { get } from 'svelte/store'
import {
  createReviewThread,
  deleteReviewComment,
  editReviewComment,
  exportReviewBundle,
  getReviewProfile,
  importReviewBundle,
  listReviewDrafts,
  listReviewThreads,
  reopenReviewThread,
  reattachReviewThread,
  replyReviewThread,
  resolveReviewThread,
  saveReviewDraft,
  saveReviewProfile,
  deleteReviewDraft,
} from '../api'
import type { ReviewBundle, ReviewDraftAnchor, ReviewThread } from '../review-types'
import { reviewThreads, type ReviewThreadFilter } from './thread-store'

export class ThreadController {
  private generation = 0
  /** The last typed text per session and key. */
  private typedDrafts = new Map<string, string>()
  /** Sent or cancelled drafts, which an older list can still contain. */
  private droppedDrafts = new Set<string>()
  /** Drafts that are being saved and comments that are being sent. They never reject. */
  private running = new Set<Promise<void>>()
  /** Per draft: the next write, and when its first unsaved letter was typed. */
  private pendingDrafts = new Map<string, { timer: number; since: number; save: () => void }>()

  async load(sessionId: string, entryId?: string) {
    const generation = ++this.generation
    reviewThreads.update((state) => ({
      ...state,
      // The same keys mean something else in another comparison.
      ...(state.sessionId === sessionId ? {} : { threads: [], drafts: new Map() }),
      sessionId,
      entryId: entryId ?? null,
      loading: true,
      error: null,
    }))
    try {
      // Text of the last moment belongs into the list too.
      await this.flushDrafts()
      const [threads, author, drafts] = await Promise.all([
        listReviewThreads(sessionId, entryId),
        getReviewProfile(),
        listReviewDrafts(sessionId),
      ])
      if (generation !== this.generation) return
      reviewThreads.update((state) => ({
        ...state,
        threads,
        author,
        drafts: new Map(drafts.map((draft) => [draft.key, draft])),
        loading: false,
        selectedThreadId: threads.some((thread) => thread.id === state.selectedThreadId)
          ? state.selectedThreadId
          : threads[0]?.id ?? null,
      }))
    } catch (error) {
      if (generation !== this.generation) return
      reviewThreads.update((state) => ({ ...state, loading: false, error: message(error) }))
    }
  }

  setFilter(filter: ReviewThreadFilter) {
    reviewThreads.update((state) => ({ ...state, filter }))
  }

  setAuthor(name: string, avatar: string | null) {
    const author = { ...get(reviewThreads).author, name: name.trim() || 'Local reviewer', avatar }
    reviewThreads.update((state) => ({
      ...state,
      author,
    }))
    void saveReviewProfile(author).catch((error) => {
      reviewThreads.update((state) => ({ ...state, error: message(error) }))
    })
  }

  saveDraft(key: string, body: string, sessionId = get(reviewThreads).sessionId, anchor?: ReviewDraftAnchor) {
    if (!sessionId) return
    const pendingKey = `${sessionId}:${key}`
    this.typedDrafts.set(pendingKey, body)
    this.droppedDrafts.delete(pendingKey)
    const now = performance.now()
    const since = this.pendingDrafts.get(pendingKey)?.since ?? now
    this.cancelPendingDraft(pendingKey)
    const save = () => {
      this.cancelPendingDraft(pendingKey)
      this.track(saveReviewDraft(sessionId, key, body, anchor).then((draft) => {
        reviewThreads.update((state) => {
          if (state.sessionId !== sessionId || this.droppedDrafts.has(pendingKey)) return state
          const drafts = new Map(state.drafts)
          drafts.set(key, draft)
          return { ...state, drafts }
        })
      }).catch((error) => reviewThreads.update((state) => ({ ...state, error: message(error) }))))
    }
    const timer = window.setTimeout(save, Math.min(400, since + 3000 - now))
    this.pendingDrafts.set(pendingKey, { timer, since, save })
  }

  isDropped(sessionId: string, key: string) {
    return this.droppedDrafts.has(`${sessionId}:${key}`)
  }

  /** A reload or closing the window waits for `send`. */
  whileSending<T>(send: () => Promise<T>) {
    const sending = send()
    this.track(sending)
    return sending
  }

  private track(work: Promise<unknown>) {
    const ended: Promise<void> = work.then(() => undefined, () => undefined).finally(() => this.running.delete(ended))
    this.running.add(ended)
  }

  /** Saves typed comments at once and waits for sent ones. To be called while their session still exists. */
  async flushDrafts() {
    while (this.pendingDrafts.size > 0 || this.running.size > 0) {
      for (const { save } of Array.from(this.pendingDrafts.values())) save()
      await Promise.all(this.running)
    }
  }

  private cancelPendingDraft(pendingKey: string) {
    window.clearTimeout(this.pendingDrafts.get(pendingKey)?.timer)
    this.pendingDrafts.delete(pendingKey)
  }

  /** Keeps the draft when more was typed while the comment was sent. */
  private deleteSentDraft(sessionId: string, key: string, body: string) {
    const pendingKey = `${sessionId}:${key}`
    if ((this.typedDrafts.get(pendingKey) ?? body).trim() === body) this.dropDraft(sessionId, key)
  }

  dropDraft(sessionId: string, key: string) {
    const pendingKey = `${sessionId}:${key}`
    this.droppedDrafts.add(pendingKey)
    this.typedDrafts.delete(pendingKey)
    this.cancelPendingDraft(pendingKey)
    reviewThreads.update((state) => {
      if (state.sessionId !== sessionId) return state
      const drafts = new Map(state.drafts)
      drafts.delete(key)
      return { ...state, drafts }
    })
    void deleteReviewDraft(sessionId, key).catch((error) => {
      reviewThreads.update((state) => ({ ...state, error: message(error) }))
    })
  }

  select(threadId: string) {
    reviewThreads.update((state) => ({ ...state, selectedThreadId: threadId }))
  }

  navigate(direction: 1 | -1) {
    const state = get(reviewThreads)
    const visible = state.filter === 'all'
      ? state.threads
      : state.threads.filter((thread) => thread.state === state.filter)
    if (visible.length === 0) return
    const index = Math.max(0, visible.findIndex((thread) => thread.id === state.selectedThreadId))
    this.select(visible[(index + direction + visible.length) % visible.length]!.id)
  }

  async create(side: 'deletions' | 'additions', lineNumber: number, body: string) {
    const state = get(reviewThreads)
    if (!state.sessionId || !state.entryId) throw new Error('No review entry is selected.')
    return this.mutate(async () => {
      const thread = await createReviewThread({
        sessionId: state.sessionId!,
        entryId: state.entryId!,
        side,
        lineNumber,
        body,
        author: state.author,
      })
      // Before the list loads again, or the sent text would come back with it.
      this.deleteSentDraft(state.sessionId!, `new:${state.entryId}`, body)
      return thread
    })
  }

  async reply(threadId: string, body: string, draftKey: string) {
    const state = get(reviewThreads)
    if (!state.sessionId) throw new Error('No review session is active.')
    return this.mutate(async () => {
      const thread = await replyReviewThread({
        sessionId: state.sessionId!, threadId, body, author: state.author,
      })
      this.deleteSentDraft(state.sessionId!, draftKey, body)
      return thread
    })
  }

  async edit(threadId: string, commentId: string, body: string, draftKey: string) {
    const state = get(reviewThreads)
    if (!state.sessionId) throw new Error('No review session is active.')
    return this.mutate(async () => {
      const thread = await editReviewComment(state.sessionId!, threadId, commentId, body)
      this.deleteSentDraft(state.sessionId!, draftKey, body)
      return thread
    })
  }

  async remove(threadId: string, commentId: string) {
    const state = get(reviewThreads)
    if (!state.sessionId) throw new Error('No review session is active.')
    reviewThreads.update((value) => ({ ...value, saving: true, error: null }))
    try {
      const thread = await deleteReviewComment(state.sessionId, threadId, commentId)
      reviewThreads.update((value) => ({
        ...value,
        saving: false,
        threads: thread
          ? replaceThread(value.threads, thread)
          : value.threads.filter((item) => item.id !== threadId),
      }))
      notifyReviewChanged(state.sessionId, state.entryId)
    } catch (error) {
      reviewThreads.update((value) => ({ ...value, saving: false, error: message(error) }))
      throw error
    }
  }

  async resolve(threadId: string) {
    return this.setState(threadId, true)
  }

  async reopen(threadId: string) {
    return this.setState(threadId, false)
  }

  async reattach(threadId: string, side: 'deletions' | 'additions', lineNumber: number) {
    const state = get(reviewThreads)
    if (!state.sessionId || !state.entryId) throw new Error('No review entry is selected.')
    return this.mutate(() => reattachReviewThread({
      sessionId: state.sessionId!,
      entryId: state.entryId!,
      threadId,
      side,
      lineNumber,
    }))
  }

  async export(format: 'json' | 'markdown') {
    const sessionId = get(reviewThreads).sessionId
    if (!sessionId) throw new Error('No review session is active.')
    const result = await exportReviewBundle(sessionId)
    return format === 'json' ? result.json : result.markdown
  }

  async import(bundle: ReviewBundle) {
    const sessionId = get(reviewThreads).sessionId
    if (!sessionId) throw new Error('No review session is active.')
    const threads = await importReviewBundle(sessionId, bundle)
    reviewThreads.update((state) => ({ ...state, threads, error: null }))
    notifyReviewChanged(sessionId, get(reviewThreads).entryId)
  }

  private async setState(threadId: string, resolved: boolean) {
    const sessionId = get(reviewThreads).sessionId
    if (!sessionId) throw new Error('No review session is active.')
    return this.mutate(() => resolved
      ? resolveReviewThread(sessionId, threadId)
      : reopenReviewThread(sessionId, threadId))
  }

  private async mutate(operation: () => Promise<ReviewThread>) {
    reviewThreads.update((state) => ({ ...state, saving: true, error: null }))
    try {
      const thread = await this.whileSending(operation)
      reviewThreads.update((state) => ({
        ...state,
        saving: false,
        threads: replaceThread(state.threads, thread),
        selectedThreadId: thread.id,
      }))
      const state = get(reviewThreads)
      notifyReviewChanged(state.sessionId, state.entryId)
      return thread
    } catch (error) {
      reviewThreads.update((state) => ({ ...state, saving: false, error: message(error) }))
      throw error
    }
  }
}

function replaceThread(threads: ReviewThread[], replacement: ReviewThread) {
  const index = threads.findIndex((thread) => thread.id === replacement.id)
  if (index < 0) return [...threads, replacement]
  const next = threads.slice()
  next[index] = replacement
  return next
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

function notifyReviewChanged(sessionId: string | null, entryId: string | null) {
  if (!sessionId) return
  window.dispatchEvent(new CustomEvent('diffly:review-changed', {
    detail: { sessionId, entryId },
  }))
}

export const reviewThreadController = new ThreadController()

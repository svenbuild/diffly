import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import { ThreadController } from './thread-controller'
import { reviewThreads } from './thread-store'

vi.mock('../api', () => ({
  saveReviewDraft: vi.fn(async (_session: string, key: string, body: string) => ({ key, body })),
  deleteReviewDraft: vi.fn(async () => undefined),
}))

describe('comment drafts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.mocked(api.saveReviewDraft).mockClear()
    reviewThreads.update((state) => ({ ...state, sessionId: 'session', drafts: new Map() }))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('are saved at once by flushDrafts, and only once', async () => {
    const controller = new ThreadController()
    controller.saveDraft('new:a', 'first')
    controller.saveDraft('new:a', 'first and more')
    controller.saveDraft('reply:b', 'answer')
    await controller.flushDrafts()
    await vi.advanceTimersByTimeAsync(1000)
    expect(vi.mocked(api.saveReviewDraft).mock.calls).toEqual([
      ['session', 'new:a', 'first and more'],
      ['session', 'reply:b', 'answer'],
    ])
  })

  it('that were deleted stay deleted', async () => {
    const controller = new ThreadController()
    controller.saveDraft('new:a', 'first')
    controller.deleteDraft('new:a')
    await controller.flushDrafts()
    expect(api.saveReviewDraft).not.toHaveBeenCalled()
  })

  it('that cannot be saved do not stop a reload', async () => {
    vi.mocked(api.saveReviewDraft).mockRejectedValueOnce(new Error('disk full'))
    const controller = new ThreadController()
    controller.saveDraft('new:a', 'first')
    await expect(controller.flushDrafts()).resolves.toBeUndefined()
  })
})

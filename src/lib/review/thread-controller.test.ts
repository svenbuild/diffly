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
    vi.mocked(api.saveReviewDraft).mockReset()
    vi.mocked(api.saveReviewDraft).mockImplementation(async (_session, key, body) => ({ key, body }) as never)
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

  it('are waited for by every flush, also when more is typed meanwhile', async () => {
    const saves: Array<() => void> = []
    vi.mocked(api.saveReviewDraft).mockImplementation((_session, key, body) => (
      new Promise((resolve) => saves.push(() => resolve({ key, body } as never)))
    ))
    const controller = new ThreadController()
    controller.saveDraft('new:a', 'first')
    const ended: string[] = []
    const flushes = ['one', 'two'].map((name) => controller.flushDrafts().then(() => ended.push(name)))
    controller.saveDraft('new:a', 'first and more')
    await vi.advanceTimersByTimeAsync(0)
    expect(ended).toEqual([])
    saves[0]!()
    await vi.advanceTimersByTimeAsync(0)
    expect(ended).toEqual([])
    saves[1]!()
    await Promise.all(flushes)
    expect(vi.mocked(api.saveReviewDraft).mock.lastCall).toEqual(['session', 'new:a', 'first and more'])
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

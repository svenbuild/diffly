import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import * as api from '../api'
import { ThreadController } from './thread-controller'
import { reviewThreads } from './thread-store'

vi.mock('../api', () => ({
  saveReviewDraft: vi.fn(async (_session: string, key: string, body: string) => ({ key, body })),
  deleteReviewDraft: vi.fn(async () => undefined),
  createReviewThread: vi.fn(),
  editReviewComment: vi.fn(),
}))

describe('comment drafts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { setTimeout, clearTimeout })
    vi.mocked(api.deleteReviewDraft).mockClear()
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
      ['session', 'new:a', 'first and more', undefined],
      ['session', 'reply:b', 'answer', undefined],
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
    expect(vi.mocked(api.saveReviewDraft).mock.lastCall).toEqual(['session', 'new:a', 'first and more', undefined])
  })

  it('are saved at the latest after 3 seconds of typing, each box on its own', async () => {
    const controller = new ThreadController()
    const saved = (key: string) => [...vi.mocked(api.saveReviewDraft).mock.calls].reverse()
      .find((call) => call[1] === key)?.[2].length ?? 0
    // A letter every 110 ms for 12 seconds. The second box starts a second later.
    for (let letter = 1; letter <= 109; letter++) {
      const typed = { 'new:a': letter, 'reply:b': Math.max(0, letter - 10) }
      for (const [key, length] of Object.entries(typed)) {
        if (length > 0) controller.saveDraft(key, 'x'.repeat(length))
      }
      await vi.advanceTimersByTimeAsync(110)
      for (const [key, length] of Object.entries(typed)) {
        expect(length - saved(key)).toBeLessThanOrEqual(Math.ceil(3000 / 110))
      }
    }
    // Not more often than needed.
    expect(vi.mocked(api.saveReviewDraft).mock.calls.length).toBeLessThanOrEqual(8)
  })

  it.each(['cancelled', 'sent'])('that are %s while typing had them saved stay away', async (end) => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true })
    vi.mocked(api.createReviewThread).mockResolvedValue({ id: 'thread' } as never)
    let finishSave!: () => void
    vi.mocked(api.saveReviewDraft).mockImplementation((_session, key, body) => new Promise((resolve) => {
      finishSave = () => resolve({ key, body } as never)
    }))
    const controller = new ThreadController()
    reviewThreads.update((state) => ({ ...state, entryId: 'a' }))
    let body = ''
    while (vi.mocked(api.saveReviewDraft).mock.calls.length === 0 && body.length < 100) {
      controller.saveDraft('new:a', body += 'x')
      await vi.advanceTimersByTimeAsync(110)
    }
    controller.saveDraft('new:a', body += 'x')
    if (end === 'sent') await controller.create('additions', 1, body)
    else controller.dropDraft('session', 'new:a')
    finishSave()
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.saveReviewDraft).toHaveBeenCalledTimes(1)
    expect(api.deleteReviewDraft).toHaveBeenCalledTimes(1)
    expect(controller.isDropped('session', 'new:a')).toBe(true)
    expect(get(reviewThreads).drafts.has('new:a')).toBe(false)
  })

  it('of sent comments are not saved again', async () => {
    const controller = new ThreadController()
    vi.mocked(api.createReviewThread).mockResolvedValueOnce({ id: 'thread' } as never)
    vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true })
    reviewThreads.update((state) => ({ ...state, entryId: 'a' }))
    controller.saveDraft('new:a', 'first')
    await controller.create('additions', 1, 'first')
    await controller.flushDrafts()
    expect(api.saveReviewDraft).not.toHaveBeenCalled()
  })

  it('stay for text that was typed while the comment was sent', async () => {
    let send!: () => void
    vi.mocked(api.createReviewThread).mockImplementation(() => new Promise((resolve) => {
      send = () => resolve({ id: 'thread' } as never)
    }))
    vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true })
    const controller = new ThreadController()
    reviewThreads.update((state) => ({ ...state, entryId: 'a' }))
    controller.saveDraft('new:a', 'sent ')
    const sending = controller.create('additions', 1, 'sent')
    controller.saveDraft('new:a', 'sent and more')
    // A reload has to wait for the comment, or its draft would come back.
    let flushed = false
    const flushing = controller.flushDrafts().then(() => { flushed = true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(flushed).toBe(false)
    send()
    await Promise.all([sending, flushing])
    expect(api.deleteReviewDraft).not.toHaveBeenCalled()
    expect(get(reviewThreads).drafts.get('new:a')).toMatchObject({ body: 'sent and more' })
  })

  it('of a comparison that was opened meanwhile stay when a comment is sent late', async () => {
    let send!: () => void
    vi.mocked(api.createReviewThread).mockImplementation(() => new Promise((resolve) => {
      send = () => resolve({ id: 'thread' } as never)
    }))
    vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true })
    const controller = new ThreadController()
    reviewThreads.update((state) => ({ ...state, sessionId: 'old', entryId: 'file' }))
    controller.saveDraft('new:file', 'sent')
    const sending = controller.create('additions', 1, 'sent')
    reviewThreads.update((state) => ({ ...state, sessionId: 'new', entryId: 'file' }))
    controller.saveDraft('new:file', 'other text')
    send()
    await sending
    await controller.flushDrafts()
    expect(vi.mocked(api.deleteReviewDraft).mock.calls).toEqual([['old', 'new:file']])
    expect(vi.mocked(api.saveReviewDraft).mock.lastCall).toEqual(['new', 'new:file', 'other text', undefined])
    expect(get(reviewThreads).drafts.get('new:file')).toMatchObject({ body: 'other text' })
  })

  it('of a saved edit go away, but stay when saving fails', async () => {
    vi.stubGlobal('window', { setTimeout, clearTimeout, dispatchEvent: () => true })
    const controller = new ThreadController()
    controller.saveDraft('edit:one:', 'changed')
    controller.saveDraft('edit:two:', 'other')
    vi.mocked(api.editReviewComment).mockRejectedValueOnce(new Error('disk full'))
    await expect(controller.edit('thread', 'one', 'changed', 'edit:one:')).rejects.toThrow('disk full')
    await controller.flushDrafts()
    expect([...get(reviewThreads).drafts.keys()]).toEqual(['edit:one:', 'edit:two:'])
    vi.mocked(api.editReviewComment).mockResolvedValueOnce({ id: 'thread' } as never)
    await controller.edit('thread', 'one', 'changed', 'edit:one:')
    expect([...get(reviewThreads).drafts.keys()]).toEqual(['edit:two:'])
    expect(vi.mocked(api.deleteReviewDraft).mock.calls).toEqual([['session', 'edit:one:']])
  })

  it('that cannot be saved do not stop a reload', async () => {
    vi.mocked(api.saveReviewDraft).mockRejectedValueOnce(new Error('disk full'))
    const controller = new ThreadController()
    controller.saveDraft('new:a', 'first')
    await expect(controller.flushDrafts()).resolves.toBeUndefined()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffLineAnnotation } from '@pierre/diffs'
import * as api from '../api'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import { dropInlineDraft, loadInlineDrafts, moveToSession, saveInlineDraft, sendInlineComment, sendInlineReply, withStoredDrafts } from './inline-drafts'

vi.mock('../api', () => ({
  saveReviewDraft: vi.fn(async (_session: string, key: string, body: string) => ({ key, body })),
  deleteReviewDraft: vi.fn(async () => undefined),
  listReviewDrafts: vi.fn(async () => []),
}))

const box = (text: string, lineNumber = 3): DiffLineAnnotation<DifflyCommentAnnotation> => ({
  side: 'additions', lineNumber, metadata: { id: `box ${lineNumber}`, text, draft: true, sessionId: 's', entryId: 'a:b' },
})
const stored = (key: string, body: string) => ({ key, body, updatedAt: '' })
const KEY = 'inline:additions:3:a:b'

describe('comments beside a line', () => {
  beforeEach(() => vi.stubGlobal('window', { setTimeout, clearTimeout }))
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('come back for their file and line, but not twice', () => {
    const drafts = [stored(KEY, 'text'), stored('inline:deletions:9:other', 'x'), stored('new:a:b', 'y')]
    expect(withStoredDrafts([], drafts, 'new session', 'a:b')).toEqual([
      { side: 'additions', lineNumber: 3, metadata: { id: KEY, text: 'text', draft: true, restored: true, draftKey: KEY, sessionId: 'new session', entryId: 'a:b' } },
    ])
    const open = box('newer text')
    expect(withStoredDrafts([open], drafts, 'new session', 'a:b')).toEqual([open])
    expect(open.metadata.sessionId).toBe('new session')
  })

  it('belong to the file in every Git tab', async () => {
    const open = box('typed')
    open.metadata.entryId = 'git:staged::a.txt'
    saveInlineDraft(open)
    await loadInlineDrafts('s')
    const [, key] = vi.mocked(api.saveReviewDraft).mock.lastCall!
    expect(withStoredDrafts([], [stored(key, 'typed')], 's', 'git:all::a.txt')).toHaveLength(1)
    expect(withStoredDrafts([], [stored(key, 'typed')], 's', 'git:all::b.txt')).toHaveLength(0)
    expect(withStoredDrafts([open], [stored(key, 'typed')], 's', 'git:unstaged::a.txt')).toEqual([open])
    dropInlineDraft(open)
    expect(withStoredDrafts([], [stored(key, 'typed')], 's', 'git:all::a.txt')).toEqual([])
  })

  it('belong to a renamed file in every Git tab', () => {
    const open = box('typed')
    open.metadata.entryId = 'git:all:old.txt:new.txt'
    saveInlineDraft(open)
    open.metadata.entryId = 'git:unstaged::new.txt'
    dropInlineDraft(open)
    const drafts = ['git:new.txt', 'git:old.txt:new.txt'].map((file) => stored(`inline:additions:3:${file}`, 'typed'))
    expect(withStoredDrafts([], drafts, 's', 'git:all:old.txt:new.txt')).toEqual([])
  })

  it('and sent ones go to the new session after a reload', () => {
    const open = box('typed')
    const sent = box('sent', 5)
    Object.assign(sent.metadata, { draft: false, threadId: 't' })
    const buttons = { side: 'additions' as const, lineNumber: 1, metadata: { id: 'hunk', text: '' } }
    moveToSession([open, sent, buttons], 'new')
    expect([open, sent, buttons].map(({ metadata }) => (metadata as DifflyCommentAnnotation).sessionId)).toEqual(['new', 'new', undefined])
    dropInlineDraft(open)
    expect(withStoredDrafts([], [stored(KEY, 'typed')], 'new', 'a:b')).toEqual([])
  })

  it('leave the other comments alone when they cannot be read', async () => {
    vi.mocked(api.listReviewDrafts).mockRejectedValueOnce(new Error('Review drafts are corrupt.'))
    const messages: string[] = []
    expect(await loadInlineDrafts('s', (message) => messages.push(message))).toEqual([])
    expect(messages).toEqual(['Review drafts are corrupt.'])
  })

  it('are stored before their comparison is loaded again', async () => {
    saveInlineDraft(box('typed'))
    await loadInlineDrafts('s')
    expect(api.saveReviewDraft).toHaveBeenCalledWith('s', KEY, 'typed', undefined)
  })

  it('stay away once they are cancelled, also when an older list arrives later', () => {
    saveInlineDraft(box('typed'))
    dropInlineDraft(box('typed'))
    expect(withStoredDrafts([], [stored(KEY, 'typed')], 's', 'a:b')).toEqual([])
    saveInlineDraft(box('typed again'))
    expect(withStoredDrafts([], [stored(KEY, 'typed again')], 's', 'a:b')).toHaveLength(1)
  })

  it('are waited for while they are sent, and stored again if that fails', async () => {
    let fail!: () => void
    const sending = sendInlineComment(box('sent'), () => new Promise<void>((_resolve, reject) => {
      fail = () => reject(new Error('offline'))
    }))
    let flushed = false
    const loading = loadInlineDrafts('s').then(() => { flushed = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(flushed).toBe(false)
    vi.mocked(api.saveReviewDraft).mockClear()
    fail()
    await expect(sending).rejects.toThrow('offline')
    await loading
    expect(api.saveReviewDraft).toHaveBeenCalledWith('s', KEY, 'sent', undefined)
  })
})

describe('a reply beside a line', () => {
  beforeEach(() => vi.stubGlobal('window', { setTimeout, clearTimeout }))
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })
  const reply = (replyDraft: string) => {
    const annotation = box('the comment')
    Object.assign(annotation.metadata, { draft: false, threadId: 't', replyDraft })
    return annotation
  }

  it('is stored apart from the reply in the list of comments, and dropped when it is emptied', async () => {
    saveInlineDraft(reply('typed'))
    await loadInlineDrafts('s')
    expect(vi.mocked(api.saveReviewDraft).mock.calls).toEqual([['s', 'inline-reply:t', 'typed', undefined]])
    saveInlineDraft(reply(' '))
    expect(vi.mocked(api.deleteReviewDraft).mock.calls).toEqual([['s', 'inline-reply:t']])
  })

  it('is waited for while it is sent, and dropped only when that worked', async () => {
    await expect(sendInlineReply(reply('typed'), () => Promise.reject(new Error('offline')))).rejects.toThrow('offline')
    expect(api.deleteReviewDraft).not.toHaveBeenCalled()

    let finish!: () => void
    const sending = sendInlineReply(reply('typed'), () => new Promise<void>((resolve) => { finish = resolve }))
    const loading = loadInlineDrafts('s')
    await new Promise((resolve) => setTimeout(resolve))
    expect(api.listReviewDrafts).not.toHaveBeenCalled()
    expect(api.deleteReviewDraft).not.toHaveBeenCalled()
    finish()
    await Promise.all([sending, loading])
    expect(vi.mocked(api.deleteReviewDraft).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(api.listReviewDrafts).mock.invocationCallOrder[0]!)
  })
})

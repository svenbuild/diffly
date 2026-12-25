import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffLineAnnotation } from '@pierre/diffs'
import * as api from '../api'
import type { DifflyCommentAnnotation } from '../compare/directory-code-view-comments'
import { dropInlineDraft, loadInlineDrafts, saveInlineDraft, sendInlineComment, withStoredDrafts } from './inline-drafts'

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
      { side: 'additions', lineNumber: 3, metadata: { id: KEY, text: 'text', draft: true, sessionId: 'new session', entryId: 'a:b' } },
    ])
    const open = box('newer text')
    expect(withStoredDrafts([open], drafts, 'new session', 'a:b')).toEqual([open])
    expect(open.metadata.sessionId).toBe('new session')
  })

  it('are stored before their comparison is loaded again', async () => {
    saveInlineDraft(box('typed'))
    await loadInlineDrafts('s')
    expect(api.saveReviewDraft).toHaveBeenCalledWith('s', KEY, 'typed')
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
    expect(api.saveReviewDraft).toHaveBeenCalledWith('s', KEY, 'sent')
  })
})

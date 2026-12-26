import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ReviewPreferencesStore } from './review-preferences-store'

describe('ReviewPreferencesStore', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'diffly-review-preferences-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('persists the local author profile and comment drafts atomically', async () => {
    const store = new ReviewPreferencesStore(root)
    const original = await store.getProfile()
    expect(original.id).toBeTruthy()

    await store.saveProfile({ ...original, name: 'Ada', avatar: 'avatar.png' })
    expect(await new ReviewPreferencesStore(root).getProfile()).toMatchObject({ name: 'Ada', avatar: 'avatar.png' })

    const identity = 'a'.repeat(64)
    await store.saveDraft(identity, 'reply:thread-1', 'Unfinished reply')
    expect(await new ReviewPreferencesStore(root).listDrafts(identity)).toMatchObject([
      { key: 'reply:thread-1', body: 'Unfinished reply' },
    ])
    await store.removeDraft(identity, 'reply:thread-1')
    expect(await store.listDrafts(identity)).toEqual([])
  })

  it('keeps the line of a comment, and the text also without a usable line', async () => {
    const identity = 'a'.repeat(64)
    const store = new ReviewPreferencesStore(root)
    const anchor = { revision: 'r', lines: [null, 'line'] }
    await store.saveDraft(identity, 'inline:additions:3:a', 'text', anchor)
    await store.saveDraft(identity, 'inline:additions:4:a', 'other text', { lines: 'broken' })
    expect((await new ReviewPreferencesStore(root).listDrafts(identity)).map((draft) => [draft.body, draft.anchor]))
      .toEqual([['text', anchor], ['other text', undefined]])
  })
})

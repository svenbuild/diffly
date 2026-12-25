import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyPartialChange, openEditableDocument } from '../api'
import { applyInlineChange } from './inline-hunks'

vi.mock('../api', () => ({
  applyPartialChange: vi.fn(),
  listReviewHunks: vi.fn(),
  openEditableDocument: vi.fn(),
  undoWorkspaceOperation: vi.fn(),
}))

const selection = { fingerprint: { changeHash: 'hash' }, changeIndex: 0 } as never
const revision = { sha256: 'revision' }
const session = { sessionId: 's', entries: [] }

describe('applyInlineChange', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget())
    vi.mocked(openEditableDocument).mockResolvedValue({ revision } as never)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetAllMocks()
  })

  it('hands the session of the change to the refresh and sends the current revision', async () => {
    vi.mocked(applyPartialChange).mockResolvedValue(session as never)
    const refresh = vi.fn()

    await applyInlineChange('s', 'entry', 'stage', selection, refresh)

    expect(applyPartialChange).toHaveBeenCalledExactlyOnceWith({
      sessionId: 's', entryId: 'entry', operation: 'stage', selections: [selection],
      leftRevision: null, rightRevision: revision,
    })
    expect(refresh).toHaveBeenCalledExactlyOnceWith(session)
  })

  it('asks for a new refresh when two changes overlap', async () => {
    vi.mocked(applyPartialChange).mockResolvedValue(session as never)
    const refresh = vi.fn()

    await Promise.all([
      applyInlineChange('s', 'a', 'stage', selection, refresh),
      applyInlineChange('s', 'b', 'stage', selection, refresh),
    ])

    expect(refresh.mock.calls).toEqual([[undefined], [undefined]])
  })

  it('passes a failed change on without touching the view', async () => {
    vi.mocked(applyPartialChange).mockRejectedValue(new Error('STALE_DOCUMENT'))
    const refresh = vi.fn()

    await expect(applyInlineChange('s', 'entry', 'stage', selection, refresh)).rejects.toThrow('STALE_DOCUMENT')
    expect(refresh).not.toHaveBeenCalled()
  })
})

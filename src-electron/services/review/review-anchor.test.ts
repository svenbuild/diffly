import { describe, expect, it } from 'vitest'
import { createReviewAnchor, relocateReviewAnchor } from './review-anchor'

describe('review anchor relocation', () => {
  it('relocates a uniquely matching line and context', () => {
    const anchor = createReviewAnchor({
      contents: 'one\ntwo\nanchor\nfour\nfive\n',
      side: 'additions',
      lineNumber: 3,
      revision: 'old',
    })
    const result = relocateReviewAnchor(anchor, 'inserted\none\ntwo\nanchor\nfour\nfive\n', 'new')
    expect(result.state).toBe('relocated')
    expect(result.anchor.lineNumber).toBe(4)
    expect(result.anchor.revision).toBe('new')
  })

  it('marks ambiguous and missing anchors outdated', () => {
    const anchor = createReviewAnchor({
      contents: 'same\n',
      side: 'deletions',
      lineNumber: 1,
      revision: 'old',
    })
    expect(relocateReviewAnchor({ ...anchor, lineNumber: 5 }, 'same\nsame\n', 'new').state).toBe('outdated')
    expect(relocateReviewAnchor(anchor, 'gone\n', 'new').state).toBe('outdated')
  })

  it('keeps the original line when the same lines occur more than once', () => {
    const block = 'one\ntwo\nthree\nanchor\nfive\nsix\nseven\n'
    const contents = block.repeat(3)
    const anchor = createReviewAnchor({ contents, side: 'additions', lineNumber: 11, revision: 'old form' })
    const kept = relocateReviewAnchor(anchor, contents, 'new form')
    expect(kept).toMatchObject({ state: 'relocated', anchor: { lineNumber: 11, revision: 'new form' } })
    expect(relocateReviewAnchor(anchor, `inserted\n${contents}`, 'new').state).toBe('outdated')
  })
})

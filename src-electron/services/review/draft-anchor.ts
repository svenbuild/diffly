import type { ReviewDraftAnchor } from '../../../src/lib/review-types'

/** Without a usable anchor the text is still there, at the number of its line. */
export function readDraftAnchor(value: unknown): ReviewDraftAnchor | undefined {
  const { revision, lines } = (value ?? {}) as Partial<Record<keyof ReviewDraftAnchor, unknown>>
  return typeof revision === 'string' && Array.isArray(lines) && lines.every((line) => line === null || typeof line === 'string')
    ? { revision, lines } : undefined
}

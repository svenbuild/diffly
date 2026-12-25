import { writable } from 'svelte/store'
import type { ReviewHunkSummary } from '../review-types'

export interface HunkResolutionState {
  hunksByEntry: Map<string, ReviewHunkSummary[]>
  loadingEntryId: string | null
  error: string | null
}

export const hunkResolution = writable<HunkResolutionState>({
  hunksByEntry: new Map(),
  loadingEntryId: null,
  error: null,
})

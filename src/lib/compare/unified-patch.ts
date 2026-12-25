import { formatPatch, OMIT_HEADERS, structuredPatch } from 'diff'

/** Combined left+right text length above which copyPatch refuses to run. */
export const MAX_PATCH_SOURCE_LENGTH = 4 * 1024 * 1024

// Limits how long the window can stand still for a huge, heavily changed file.
const MAX_CHANGED_LINES = 2000
const DIFF_TIMEOUT_MS = 200

export interface UnifiedPatchInput {
  leftLabel: string
  rightLabel: string
  leftText: string
  rightText: string
  /** Unchanged context lines around each hunk. Defaults to 3. */
  context?: number
}

export function buildUnifiedPatch(input: UnifiedPatchInput): string {
  const { leftLabel, rightLabel, leftText, rightText, context = 3 } = input
  const header = `--- ${leftLabel}\n+++ ${rightLabel}\n`
  if (leftText === rightText) return header

  const patch = structuredPatch(leftLabel, rightLabel, leftText, rightText, undefined, undefined, {
    context,
    maxEditLength: MAX_CHANGED_LINES,
    timeout: DIFF_TIMEOUT_MS,
  }) ?? replaceAllPatch(input)
  return header + formatPatch(patch, OMIT_HEADERS)
}

/** Without a line diff in time, one hunk replaces the whole file. That is still a valid patch. */
function replaceAllPatch({ leftLabel, rightLabel, leftText, rightText }: UnifiedPatchInput) {
  const patch = structuredPatch(leftLabel, rightLabel, leftText, '')
  const insertion = structuredPatch(leftLabel, rightLabel, '', rightText)
  const [removed, added] = [patch.hunks[0], insertion.hunks[0]]
  if (!removed || !added) return removed ? patch : insertion
  patch.hunks = [{ ...removed, newStart: 1, newLines: added.newLines, lines: [...removed.lines, ...added.lines] }]
  return patch
}

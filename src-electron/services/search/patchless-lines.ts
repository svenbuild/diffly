import type { TextDiffPayload } from '../../../src/lib/types'
import { continueStepSearch, startStepSearch } from '../../../src/lib/compare/fast-line-diff'
import type { DiffSessionService, SearchDocumentDescriptor } from '../diff/diff-session-service'
import type { ProviderEntryData } from '../diff/provider'
import { reconstructPatchText } from '../providers/github-provider'

// The same number as in the diff view.
const CONTEXT_LINES = 4
const SLICE_MS = 6
const STEP_MS = 2
const LINES_PER_STEP = 1000
/** Diff steps after which a file counts as too complex. Not a time, so that a busy PC gives the same result. */
const MAX_DIFF_STEPS = 5e8
const CHANGED = 1
const CONTEXT = 2

interface LineSet { has(line: number): boolean }
interface SideLines { changed: LineSet; context: LineSet }
export interface SearchLines { left: SideLines; right: SideLines }

/** One byte per line, because a search can hold many files. Line numbers start with 1. */
interface LineMarks { left: Uint8Array; right: Uint8Array }

export function hasGitPatch(entry: ProviderEntryData) {
  return entry.kind === 'gitRef' || (entry.kind === 'gitWorkingTree' && entry.status !== 'untracked')
}

/** Finds the changed lines of entries without a patch from Git, as the diff view shows them. */
export function createPatchlessLines(
  sessions: DiffSessionService,
  sessionId: string,
  documents: SearchDocumentDescriptor[],
  isCancelled: () => boolean,
) {
  const cache = new Map<string, ReturnType<typeof load>>()
  const openDocuments = new Map<string, number>()
  for (const { entryId } of documents) openDocuments.set(entryId, (openDocuments.get(entryId) ?? 0) + 1)
  let lastRun: Promise<unknown> = Promise.resolve()

  async function load(entryId: string) {
    const { text } = await sessions.openEntryForSearch(sessionId, entryId)
    // The diff view takes a single CR for a part of the line, the search for its end.
    if (!text || /\r(?!\n)/.test(text.leftText) || /\r(?!\n)/.test(text.rightText)) return null
    // One file of a search at a time. Other searches take turns with it.
    const run = lastRun.then(() => runInSlices(lineMarkSteps(text), isCancelled))
    lastRun = run.catch(() => undefined)
    const marks = await run
    const entry = sessions.getProviderEntry(sessionId, entryId)
    if (marks && entry.kind === 'githubPullRequest' && entry.patch) {
      const added = reconstructPatchText(entry.patch)?.addedLines
      added?.left.forEach((line) => { marks.left[line] = 0 })
      added?.right.forEach((line) => { marks.right[line] = 0 })
    }
    return marks && { text, lines: { left: sideLines(marks.left), right: sideLines(marks.right) } }
  }

  return {
    /** Null when the lines are not known for exactly this text. */
    async find({ entryId, side }: SearchDocumentDescriptor, contents: string): Promise<SearchLines | null> {
      const value = cache.get(entryId) ?? load(entryId)
      cache.set(entryId, value)
      const loaded = await value
      return loaded && loaded.text[`${side}Text`] === contents ? loaded.lines : null
    },
    /** To be called once per document. The last one of an entry frees its lines. */
    release(entryId: string) {
      const open = openDocuments.get(entryId)! - 1
      openDocuments.set(entryId, open)
      if (open === 0) cache.delete(entryId)
    },
  }
}

function sideLines(marks: Uint8Array): SideLines {
  return { changed: { has: (line) => marks[line] === CHANGED }, context: { has: (line) => marks[line] === CONTEXT } }
}

let sliceStart = 0
let lastSlice: Promise<unknown> = Promise.resolve()

/** Null when cancelled. All runs together use one slice per turn of the event loop. */
async function runInSlices<Result>(steps: Generator<void, Result>, isCancelled: () => boolean) {
  while (true) {
    if (performance.now() - sliceStart > SLICE_MS) {
      if (isCancelled()) return null
      lastSlice = lastSlice.then(() => new Promise((resolve) => setImmediate(resolve)))
      await lastSlice
      sliceStart = performance.now()
    }
    const step = steps.next()
    if (step.done) return step.value
  }
}

/** Pauses often, so that the caller can let other work run. */
export function* lineMarkSteps({ leftText, rightText }: Pick<TextDiffPayload, 'leftText' | 'rightText'>): Generator<void, LineMarks | null> {
  const ids = new Map<string, number>()
  const left = yield* lineIds(leftText, ids)
  const leftIdCount = ids.size
  const right = yield* lineIds(rightText, ids)
  const marks = { left: new Uint8Array(left.length + 1), right: new Uint8Array(right.length + 1) }
  // Without a common line, as after a change of all line endings, nothing has to be compared.
  if (right.every((id) => id >= leftIdCount)) {
    marks.left.fill(CHANGED)
    marks.right.fill(CHANGED)
    return marks
  }
  const search = startStepSearch(left, right, MAX_DIFF_STEPS)
  let steps = continueStepSearch(search, Date.now() + STEP_MS)
  while (!steps) {
    yield
    steps = continueStepSearch(search, Date.now() + STEP_MS)
  }
  if (steps === 'tooManySteps') return null

  let leftLine = 1
  let rightLine = 1
  for (let step = 0; step <= steps.length; step += 1) {
    const start = rightLine
    while (leftLine <= left.length && rightLine <= right.length && left[leftLine - 1] === right[rightLine - 1]) {
      leftLine += 1
      rightLine += 1
    }
    for (let distance = 1; distance <= Math.min(CONTEXT_LINES, rightLine - start); distance += 1) {
      if (step < steps.length) {
        marks.left[leftLine - distance] = marks.right[rightLine - distance] = CONTEXT
      }
      if (step > 0) {
        const line = start + distance - 1
        marks.left[line + leftLine - rightLine] = marks.right[line] = CONTEXT
      }
    }
    if (step === steps.length) break
    if (steps[step] === 1) marks.right[rightLine++] = CHANGED
    else marks.left[leftLine++] = CHANGED
    if (step % LINES_PER_STEP === 0) yield
  }
  return marks
}

/** Equal lines, with their line breaks, get the same number. */
function* lineIds(text: string, ids: Map<string, number>): Generator<void, Int32Array> {
  const result: number[] = []
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start) + 1 || text.length
    const line = text.slice(start, end)
    start = end
    let id = ids.get(line)
    if (id === undefined) {
      id = ids.size
      ids.set(line, id)
    }
    result.push(id)
    if (result.length % LINES_PER_STEP === 0) yield
  }
  return Int32Array.from(result)
}

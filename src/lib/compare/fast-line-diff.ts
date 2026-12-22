import { lineDiff } from 'diff'

// The `diff` package walks the edit graph with one object per step and compares
// lines as strings. This runs the same walk, step for step, on numbers. Every
// tie is broken the same way, so the result is identical, only faster.

interface LineChange {
  count: number
  added: boolean
  removed: boolean
  value: string
}

type DiffLineTokens = (
  oldLines: string[],
  newLines: string[],
  options: { timeout?: number },
  callback?: unknown,
) => LineChange[] | undefined

const NO_PATH = -2
// One bit each, so 512 MB. The original has no such limit.
const MAX_STEPS = 2 ** 32

// Options that change which lines are equal or how changes are grouped keep
// using the original implementation.
const UNSUPPORTED_OPTIONS = [
  'callback',
  'comparator',
  'ignoreCase',
  'ignoreNewlineAtEof',
  'ignoreWhitespace',
  'maxEditLength',
  'oneChangePerToken',
] as const

const target = lineDiff as unknown as { diffWithOptionsObj: DiffLineTokens }
const originalDiff = target.diffWithOptionsObj

/** Speeds up every line diff made through the `diff` package in this process. */
export function installFastLineDiff() {
  target.diffWithOptionsObj = function diffWithOptionsObj(oldLines, newLines, options, callback) {
    if (callback || UNSUPPORTED_OPTIONS.some((name) => (options as Record<string, unknown>)[name])) {
      return originalDiff.call(this, oldLines, newLines, options, callback)
    }
    return diffLineTokens(oldLines, newLines, options.timeout)
  }
}

/** Returns undefined when the walk takes longer than `timeoutMs`. */
export function diffLineTokens(
  oldLines: string[],
  newLines: string[],
  timeoutMs = Infinity,
): LineChange[] | undefined {
  const ids = new Map<string, number>()
  const oldIds = toIds(oldLines, ids)
  const newIds = toIds(newLines, ids)
  const steps = findSteps(oldIds, newIds, Date.now() + timeoutMs)
  if (steps === 'tooManySteps') {
    return originalDiff.call(lineDiff, oldLines, newLines, {})
  }
  return steps && buildChanges(steps, oldIds, newIds, oldLines, newLines)
}

function toIds(lines: string[], ids: Map<string, number>) {
  const result = new Int32Array(lines.length)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    let id = ids.get(line)
    if (id === undefined) {
      id = ids.size
      ids.set(line, id)
    }
    result[index] = id
  }
  return result
}

/** Returns the insertions (1) and deletions (0) of the chosen path in order. */
function findSteps(
  oldIds: Int32Array,
  newIds: Int32Array,
  abortAfter: number,
): Uint8Array | 'tooManySteps' | undefined {
  const oldLength = oldIds.length
  const newLength = newIds.length
  const origin = oldLength + newLength + 1
  // Furthest old position per diagonal, like `bestPath` in the original.
  const furthest = new Int32Array(origin * 2 + 1).fill(NO_PATH)

  let oldIndex = 0
  while (oldIndex < oldLength && oldIndex < newLength && oldIds[oldIndex] === newIds[oldIndex]) {
    oldIndex += 1
  }
  if (oldIndex >= oldLength && oldIndex >= newLength) {
    return new Uint8Array(0)
  }
  furthest[origin] = oldIndex - 1

  // One bit per visited step, enough to walk back from the end of the path.
  let choices = new Uint8Array(1024)
  let choiceCount = 0
  const rowOffsets = [0]
  const rowStarts = [0]
  let minDiagonal = -(oldLength + newLength)
  let maxDiagonal = oldLength + newLength

  for (let editLength = 1; editLength <= oldLength + newLength; editLength += 1) {
    if (Date.now() > abortAfter) {
      return undefined
    }
    const firstDiagonal = Math.max(minDiagonal, -editLength)
    let lastDiagonal = Math.min(maxDiagonal, editLength)
    rowOffsets.push(choiceCount)
    rowStarts.push(firstDiagonal)
    if (choiceCount + editLength >= MAX_STEPS) {
      return 'tooManySteps'
    }
    const neededBytes = ((choiceCount + editLength) >>> 3) + 1
    if (neededBytes > choices.length) {
      const grown = new Uint8Array(Math.max(neededBytes, choices.length * 2))
      grown.set(choices)
      choices = grown
    }

    let removeFrom = furthest[origin + firstDiagonal - 1]!
    for (let diagonal = firstDiagonal; diagonal <= lastDiagonal; diagonal += 2) {
      const addFrom = furthest[origin + diagonal + 1]!
      furthest[origin + diagonal - 1] = NO_PATH

      const addedPosition = addFrom - diagonal
      const canAdd = addFrom !== NO_PATH && addedPosition >= 0 && addedPosition < newLength
      const canRemove = removeFrom !== NO_PATH && removeFrom + 1 < oldLength
      if (!canAdd && !canRemove) {
        choiceCount += 1
        furthest[origin + diagonal] = NO_PATH
        removeFrom = addFrom
        continue
      }

      if (!canRemove || (canAdd && removeFrom < addFrom)) {
        choices[choiceCount >>> 3]! |= 1 << (choiceCount & 7)
        oldIndex = addFrom + 1
      } else {
        oldIndex = removeFrom + 2
      }
      choiceCount += 1
      removeFrom = addFrom

      let newIndex = oldIndex - diagonal
      while (newIndex < newLength && oldIndex < oldLength && oldIds[oldIndex] === newIds[newIndex]) {
        oldIndex += 1
        newIndex += 1
      }
      furthest[origin + diagonal] = oldIndex - 1
      if (oldIndex >= oldLength) {
        if (newIndex >= newLength) {
          return walkBack(choices, rowOffsets, rowStarts, editLength, diagonal)
        }
        maxDiagonal = Math.min(maxDiagonal, diagonal - 1)
        lastDiagonal = Math.min(maxDiagonal, editLength)
      }
      if (newIndex >= newLength) {
        minDiagonal = Math.max(minDiagonal, diagonal + 1)
      }
    }
  }
  throw new Error('The line diff did not reach the end of both texts.')
}

function walkBack(
  choices: Uint8Array,
  rowOffsets: number[],
  rowStarts: number[],
  editLength: number,
  lastDiagonal: number,
) {
  const steps = new Uint8Array(editLength)
  let diagonal = lastDiagonal
  for (let row = editLength; row > 0; row -= 1) {
    const position = rowOffsets[row]! + (diagonal - rowStarts[row]!) / 2
    const added = (choices[position >>> 3]! >> (position & 7)) & 1
    steps[row - 1] = added
    diagonal += added ? 1 : -1
  }
  return steps
}

function buildChanges(
  steps: Uint8Array,
  oldIds: Int32Array,
  newIds: Int32Array,
  oldLines: string[],
  newLines: string[],
) {
  const changes: LineChange[] = []
  let oldIndex = 0
  let newIndex = 0

  const pushEqualLines = () => {
    const start = newIndex
    while (oldIndex < oldIds.length && newIndex < newIds.length && oldIds[oldIndex] === newIds[newIndex]) {
      oldIndex += 1
      newIndex += 1
    }
    if (newIndex > start) {
      changes.push({
        count: newIndex - start,
        added: false,
        removed: false,
        value: newLines.slice(start, newIndex).join(''),
      })
    }
  }

  pushEqualLines()
  for (let step = 0; step < steps.length;) {
    const added = steps[step] === 1
    const oldStart = oldIndex
    const newStart = newIndex
    // Steps of one kind form one change until equal lines follow.
    do {
      if (added) newIndex += 1
      else oldIndex += 1
      step += 1
    } while (step < steps.length && (steps[step] === 1) === added && !atEqualLines())
    changes.push({
      count: added ? newIndex - newStart : oldIndex - oldStart,
      added,
      removed: !added,
      value: added
        ? newLines.slice(newStart, newIndex).join('')
        : oldLines.slice(oldStart, oldIndex).join(''),
    })
    pushEqualLines()
  }
  return changes

  function atEqualLines() {
    return oldIndex < oldIds.length && newIndex < newIds.length && oldIds[oldIndex] === newIds[newIndex]
  }
}

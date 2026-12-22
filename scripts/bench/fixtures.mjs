// Deterministic benchmark inputs. The same seed always gives the same bytes.
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const WRITE_CONCURRENCY = 48
const WORDS = [
  'account', 'buffer', 'cache', 'channel', 'client', 'config', 'cursor', 'device', 'entry', 'event',
  'filter', 'frame', 'handler', 'index', 'layout', 'message', 'module', 'node', 'offset', 'option',
  'packet', 'parser', 'policy', 'queue', 'record', 'request', 'response', 'route', 'session', 'signal',
  'state', 'stream', 'table', 'target', 'token', 'update', 'value', 'vector', 'view', 'worker',
]
const EXTENSIONS = ['ts', 'ts', 'ts', 'js', 'css', 'json', 'md', 'c', 'h', 'py']

/** mulberry32 */
export function createRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (random, values) => values[Math.floor(random() * values.length)]

export function codeLine(random) {
  const name = `${pick(random, WORDS)}${pick(random, WORDS).replace(/^./, (char) => char.toUpperCase())}`
  const indent = '  '.repeat(Math.floor(random() * 4))
  switch (Math.floor(random() * 6)) {
    case 0: return `${indent}const ${name} = ${pick(random, WORDS)}.${pick(random, WORDS)}(${Math.floor(random() * 1000)})`
    case 1: return `${indent}if (${name} !== null && ${pick(random, WORDS)}.length > ${Math.floor(random() * 100)}) {`
    case 2: return `${indent}return ${name}(${pick(random, WORDS)}, '${pick(random, WORDS)}')`
    case 3: return `${indent}// ${pick(random, WORDS)} ${pick(random, WORDS)} ${pick(random, WORDS)} ${pick(random, WORDS)}`
    case 4: return `${indent}}`
    default: return ''
  }
}

/**
 * Spread like real source trees: median about 3 KB, mean about 7 KB, and a
 * quarter of the files above 8 KB.
 */
function sourceFileLineCount(random) {
  const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random())
  return Math.max(5, Math.min(5_000, Math.round(120 * Math.exp(1.2 * normal))))
}

export function codeLines(random, count) {
  return Array.from({ length: count }, () => codeLine(random))
}

/** Changes about `ratio` of the lines in small groups, the way an edit does. */
export function editLines(random, lines, ratio) {
  const result = []
  for (const line of lines) {
    if (random() >= ratio) {
      result.push(line)
      continue
    }
    const action = random()
    if (action < 0.6) result.push(line.replace(/\w+/, pick(random, WORDS)) + ` // ${pick(random, WORDS)}`)
    else if (action < 0.8) result.push(line, codeLine(random))
  }
  return result
}

/**
 * Writes `left` and `right` folders with `files` files, of which `changed`
 * have edited content and `oneSided` exist on a single side.
 */
export async function writeFolderFixture(root, { files, changed, oneSided, seed = 1 }) {
  const marker = join(root, `.complete-v2-${files}-${changed}-${oneSided}-${seed}`)
  const fixture = { left: join(root, 'left'), right: join(root, 'right') }
  if (existsSync(marker)) return fixture
  await rm(root, { recursive: true, force: true })
  const random = createRandom(seed)
  const paths = folderPaths(random, files)
  const changedEvery = files / Math.max(1, changed)
  const oneSidedEvery = files / Math.max(1, oneSided)
  let nextChanged = 0
  let nextOneSided = 1
  const outputs = []
  for (const [index, path] of paths.entries()) {
    const lines = codeLines(random, sourceFileLineCount(random))
    const original = `${lines.join('\n')}\n`
    let left = original
    let right = original
    if (oneSided > 0 && index >= nextOneSided) {
      nextOneSided += oneSidedEvery
      if (random() < 0.5) left = null
      else right = null
    } else if (changed > 0 && index >= nextChanged) {
      nextChanged += changedEvery
      right = `${editLines(random, lines, 0.08).join('\n')}\n// revised ${index}\n`
    }
    if (left !== null) outputs.push([join(fixture.left, path), left])
    if (right !== null) outputs.push([join(fixture.right, path), right])
  }
  await writeFiles(outputs)
  await writeFile(marker, '')
  return fixture
}

function folderPaths(random, count) {
  const paths = new Set()
  while (paths.size < count) {
    const depth = 1 + Math.floor(random() * 4)
    const folders = Array.from({ length: depth }, (_, level) =>
      `${pick(random, WORDS)}${level === 0 ? '' : Math.floor(random() * 6)}`)
    paths.add(`${folders.join('/')}/${pick(random, WORDS)}-${Math.floor(random() * 10000)}.${pick(random, EXTENSIONS)}`)
  }
  return [...paths]
}

/** Two versions of one source file with about `lineCount` lines. */
export async function writeLargeFileFixture(root, { lineCount, ratio, seed = 1, extension = 'ts' }) {
  const random = createRandom(seed)
  const lines = codeLines(random, lineCount).map((line) =>
    random() < 0.003 ? `\t${Array.from({ length: 25 }, () => pick(random, WORDS)).join(' ')}` : line)
  const left = join(root, `large-${lineCount}-${ratio}.left.${extension}`)
  const right = join(root, `large-${lineCount}-${ratio}.right.${extension}`)
  await writeFiles([
    [left, `${lines.join('\n')}\n`],
    [right, `${editLines(random, lines, ratio).join('\n')}\n`],
  ])
  return { left, right }
}

async function writeFiles(outputs) {
  for (const folder of new Set(outputs.map(([path]) => dirname(path)))) await mkdir(folder, { recursive: true })
  let next = 0
  await Promise.all(Array.from({ length: WRITE_CONCURRENCY }, async () => {
    while (next < outputs.length) {
      const [path, contents] = outputs[next]
      next += 1
      await writeFile(path, contents)
    }
  }))
}

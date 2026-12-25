import type {
  DiffEntryStatus,
  GithubCompareSource,
  GithubCommitSource,
  GithubPullRequestMetadata,
  GithubPullRequestSource,
} from '../../../src/lib/types'

// Unauthenticated GitHub REST client for public pull requests. No tokens are
// read or stored; private repositories surface as not-found/forbidden errors.

const GITHUB_API_BASE = 'https://api.github.com'
const GITHUB_API_VERSION = '2022-11-28'
const REQUEST_TIMEOUT_MS = 20_000
const MAX_GITHUB_DIFF_BYTES = 192 * 1024 * 1024

export type GithubErrorKind =
  | 'not-found'
  | 'private-repo'
  | 'rate-limited'
  | 'network-error'
  | 'api-error'
  | 'too-large'

export class GithubServiceError extends Error {
  readonly kind: GithubErrorKind

  constructor(kind: GithubErrorKind, message: string) {
    super(message)
    this.name = 'GithubServiceError'
    this.kind = kind
  }
}

export interface GithubPullRequestFile {
  filename: string
  previousFilename?: string
  status: DiffEntryStatus
  patch?: string
}

export interface GithubRawDiff {
  baseLabel: string
  headLabel: string
  files: GithubPullRequestFile[]
}


export async function fetchGithubRawDiff(
  source: GithubPullRequestSource | GithubCompareSource | GithubCommitSource,
): Promise<GithubRawDiff> {
  const diffUrl = githubRawDiffUrl(source)
  const text = await fetchGithubText(diffUrl, 'text/plain')
  const files = parseUnifiedDiffFiles(text)

  return {
    baseLabel: githubBaseLabel(source),
    headLabel: githubHeadLabel(source),
    files,
  }
}

function githubRawDiffUrl(
  source: GithubPullRequestSource | GithubCompareSource | GithubCommitSource,
) {
  if (source.kind === 'githubPullRequest') {
    return `https://github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/pull/${source.pullNumber}.diff`
  }

  return `${source.url}.diff`
}

function githubBaseLabel(source: GithubPullRequestSource | GithubCompareSource | GithubCommitSource) {
  if (source.kind === 'githubCompare') {
    return source.baseRef
  }
  if (source.kind === 'githubCommit') {
    return 'parent'
  }
  return 'base'
}

function githubHeadLabel(source: GithubPullRequestSource | GithubCompareSource | GithubCommitSource) {
  if (source.kind === 'githubCompare') {
    return source.headRef
  }
  if (source.kind === 'githubCommit') {
    return source.commitRef.slice(0, 7)
  }
  return `PR #${source.pullNumber}`
}

export async function fetchPullRequestMetadata(
  source: GithubPullRequestSource,
): Promise<GithubPullRequestMetadata> {
  const payload = await fetchGithubJson(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/pulls/${source.pullNumber}`,
  )

  if (!isRecord(payload) || !isRecord(payload.base) || !isRecord(payload.head)) {
    throw new GithubServiceError('api-error', 'GitHub returned an unexpected pull request payload.')
  }

  const baseSha = readString(payload.base.sha)
  const headSha = readString(payload.head.sha)
  if (!baseSha || !headSha) {
    throw new GithubServiceError('api-error', 'GitHub returned a pull request without base or head commit.')
  }

  return {
    owner: source.owner,
    repo: source.repo,
    pullNumber: source.pullNumber,
    title: readString(payload.title) ?? '',
    state: payload.merged_at ? 'merged' : readString(payload.state) ?? 'open',
    baseRef: readString(payload.base.ref) ?? '',
    headRef: readString(payload.head.ref) ?? '',
    baseSha,
    headSha,
    htmlUrl: readString(payload.html_url) ?? source.url,
    changedFiles: readNonNegativeInteger(payload.changed_files),
  }
}


async function fetchGithubJson(url: string): Promise<unknown> {
  const response = await githubFetch(url, 'application/vnd.github+json')
  if (!response.ok) {
    throw await githubResponseError(response)
  }

  try {
    return await response.json()
  } catch {
    throw new GithubServiceError('api-error', 'GitHub returned an unreadable response.')
  }
}

async function fetchGithubText(url: string, accept: string): Promise<string> {
  const response = await githubFetch(url, accept)
  if (!response.ok) {
    throw await githubResponseError(response)
  }

  const declaredSize = readContentLength(response)
  if (declaredSize !== null && declaredSize > MAX_GITHUB_DIFF_BYTES) {
    await discardResponseBody(response)
    throw new GithubServiceError(
      'too-large',
      'This GitHub diff is too large to load safely.',
    )
  }

  const body = await readBodyWithCap(response, MAX_GITHUB_DIFF_BYTES)
  if (body.truncated) {
    throw new GithubServiceError(
      'too-large',
      'This GitHub diff is too large to load safely.',
    )
  }

  return new TextDecoder('utf-8').decode(body.bytes)
}

async function githubFetch(url: string, accept: string): Promise<Response> {
  try {
    return await fetch(url, {
      headers: {
        Accept: accept,
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'diffly',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'follow',
    })
  } catch {
    throw new GithubServiceError(
      'network-error',
      'GitHub could not be reached. Check your network connection.',
    )
  }
}

async function githubResponseError(response: Response): Promise<GithubServiceError> {
  await discardResponseBody(response)

  if (response.status === 404) {
    return new GithubServiceError(
      'not-found',
      'GitHub could not find this pull request. It may not exist or the repository may be private.',
    )
  }

  if (response.status === 403 || response.status === 429) {
    const rateLimited = response.headers.get('x-ratelimit-remaining') === '0'
    return new GithubServiceError(
      rateLimited ? 'rate-limited' : 'private-repo',
      'GitHub could not load this diff. It may be private or rate-limited.',
    )
  }

  return new GithubServiceError(
    'api-error',
    `GitHub request failed with status ${response.status}.`,
  )
}

async function discardResponseBody(response: Response) {
  try {
    await response.body?.cancel()
  } catch {
    // Already consumed or closed.
  }
}

function readContentLength(response: Response): number | null {
  const header = response.headers.get('content-length')
  if (!header) {
    return null
  }

  const value = Number.parseInt(header, 10)
  return Number.isInteger(value) && value >= 0 ? value : null
}

async function readBodyWithCap(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    return buffer.byteLength > maxBytes
      ? { bytes: new Uint8Array(0), truncated: true }
      : { bytes: buffer, truncated: false }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!value) {
        continue
      }

      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { bytes: new Uint8Array(0), truncated: true }
      }

      chunks.push(value)
    }
  } catch {
    throw new GithubServiceError(
      'network-error',
      'GitHub file download was interrupted. Try again.',
    )
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  return { bytes, truncated: false }
}


function parseUnifiedDiffFiles(text: string): GithubPullRequestFile[] {
  const files: GithubPullRequestFile[] = []
  const lines = text.split(/\r?\n/)
  let current: ParsedDiffFile | null = null

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) {
        files.push(toGithubDiffFile(current))
      }
      current = startParsedDiffFile(line)
      continue
    }

    if (!current) {
      continue
    }

    current.patchLines.push(line)
    if (line.startsWith('new file mode ')) {
      current.status = 'added'
    } else if (line.startsWith('deleted file mode ')) {
      current.status = 'deleted'
    } else if (line.startsWith('rename from ')) {
      current.previousFilename = unquoteGitPath(line.slice('rename from '.length))
      current.status = 'renamed'
    } else if (line.startsWith('rename to ')) {
      current.filename = unquoteGitPath(line.slice('rename to '.length))
      current.status = 'renamed'
    } else if (line.startsWith('copy from ')) {
      current.previousFilename = unquoteGitPath(line.slice('copy from '.length))
      current.status = 'copied'
    } else if (line.startsWith('copy to ')) {
      current.filename = unquoteGitPath(line.slice('copy to '.length))
      current.status = 'copied'
    } else if (line.startsWith('Binary files ')) {
      current.status = current.status === 'modified' ? 'unsupported' : current.status
    }
  }

  if (current) {
    files.push(toGithubDiffFile(current))
  }

  return files.filter((file) => file.filename !== '')
}

interface ParsedDiffFile {
  filename: string
  previousFilename?: string
  status: DiffEntryStatus
  patchLines: string[]
}

function startParsedDiffFile(line: string): ParsedDiffFile {
  const paths = parseDiffGitPaths(line)
  return {
    filename: paths?.right ?? '',
    previousFilename: paths?.left,
    status: 'modified',
    patchLines: [line],
  }
}

function toGithubDiffFile(file: ParsedDiffFile): GithubPullRequestFile {
  const previousFilename =
    file.previousFilename && file.previousFilename !== file.filename
      ? file.previousFilename
      : undefined

  return {
    filename: file.filename,
    previousFilename,
    status: file.status,
    patch: file.patchLines.join('\n'),
  }
}


function parseDiffGitPaths(line: string): { left: string; right: string } | null {
  const value = line.slice('diff --git '.length)
  // Git does not quote spaces. Without a rename both names are the same, so the
  // line can be split in the middle. A rename has its own lines with the names.
  const middle = (value.length - 1) / 2
  if (value[middle] === ' ' && value.slice(2, middle) === value.slice(middle + 3)) {
    const path = stripDiffPrefix(unquoteGitPath(value.slice(0, middle)))
    return { left: path, right: path }
  }

  const first = readDiffPathToken(value, 0)
  if (!first) {
    return null
  }
  const second = readDiffPathToken(value, first.nextIndex)
  if (!second) {
    return null
  }

  return {
    left: stripDiffPrefix(first.value),
    right: stripDiffPrefix(second.value),
  }
}

function readDiffPathToken(
  value: string,
  startIndex: number,
): { value: string; nextIndex: number } | null {
  let index = startIndex
  while (value[index] === ' ') {
    index += 1
  }
  if (index >= value.length) {
    return null
  }

  if (value[index] !== '"') {
    const end = value.indexOf(' ', index)
    return {
      value: end === -1 ? value.slice(index) : value.slice(index, end),
      nextIndex: end === -1 ? value.length : end + 1,
    }
  }

  const quoted = /^"(?:[^"\\]|\\.)*"/.exec(value.slice(index))?.[0]
  return quoted ? { value: unquoteGitPath(quoted), nextIndex: index + quoted.length } : null
}

const GIT_ESCAPES: Record<string, string> = {
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
}

/** Git quotes unusual names like a C string, with the bytes of other letters in octal. */
function unquoteGitPath(path: string) {
  if (!path.startsWith('"') || !path.endsWith('"')) return path
  return path.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (match, escaped: string | undefined) =>
    escaped === undefined
      ? Buffer.from(match.slice(1).split('\\').map((byte) => parseInt(byte, 8))).toString('utf8')
      : GIT_ESCAPES[escaped] ?? escaped)
}

function stripDiffPrefix(path: string) {
  return path.startsWith('a/') || path.startsWith('b/')
    ? path.slice(2)
    : path
}


function readString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? value
    : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

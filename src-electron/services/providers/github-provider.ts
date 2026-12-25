import type {
  CompareOptions,
  DiffEntry,
  DiffEntryStatus,
  DiffSource,
  FileDiffResult,
  DocumentTarget,
  EditableDocument,
} from '../../../src/lib/types'
import type {
  DiffSessionProvider,
  DiffSessionRecordLike,
  ProviderEntryData,
  ProviderSessionData,
} from '../diff/provider'
import {
  buildFileDiffFromGithub,
  type GithubSnapshotSource,
} from '../file-diff'
import {
  fetchGithubRawDiff,
  type GithubPullRequestFile,
} from '../github/github-service'
import { readOnlyEntryCapabilities } from '../diff/capabilities'
import { readMemoryDocument } from '../documents/document-reader'
import { sha256 } from '../documents/document-revision'

// Serves GitHub diffs through the normal diff session flow. Public PR and
// compare URLs load from GitHub's raw .diff endpoint, avoiding the low
// unauthenticated REST API core limit.
export class GithubProvider implements DiffSessionProvider {
  async create(source: DiffSource, options: CompareOptions): Promise<ProviderSessionData> {
    void options
    if (!isGithubSource(source)) {
      throw new Error('Expected a GitHub diff source.')
    }

    const { baseLabel, headLabel, files } = await loadGithubRawDiff(source)

    const entries: DiffEntry[] = []
    const entryData = new Map<string, ProviderEntryData>()

    for (const file of files) {
      const entry = mapGithubFile(source, file)
      entries.push(entry)
      entryData.set(entry.id, {
        kind: 'githubPullRequest',
        owner: source.owner,
        repo: source.repo,
        sourceId: githubSourceId(source),
        baseSha: baseLabel,
        headSha: headLabel,
        leftLabel: baseLabel,
        rightLabel: headLabel,
        path: file.filename,
        oldPath: file.previousFilename ?? null,
        status: entry.status,
        patch: file.patch ?? null,
      })
    }

    return {
      entries,
      entryData,
    }
  }

  async openEntry(
    session: DiffSessionRecordLike,
    entryId: string,
    options: CompareOptions,
  ): Promise<FileDiffResult> {
    const entry = session.entryData.get(entryId)
    if (!entry) {
      throw new Error('Diff entry was not found.')
    }
    if (entry.kind !== 'githubPullRequest') {
      throw new Error('Unsupported GitHub diff entry data.')
    }

    const { left, right } = buildGithubPatchSides(entry)

    return buildFileDiffFromGithub(left, right, options)
  }

  refresh(session: DiffSessionRecordLike): Promise<ProviderSessionData> {
    return this.create(session.source, session.options)
  }

  async openDocument(
    session: DiffSessionRecordLike,
    target: DocumentTarget,
  ): Promise<EditableDocument> {
    if (target.kind !== 'scratch') {
      throw new Error('GitHub documents are read-only and open as scratch documents.')
    }
    const entry = session.entryData.get(target.sourceEntryId)
    if (!entry || entry.kind !== 'githubPullRequest') {
      throw new Error('GitHub diff entry was not found.')
    }
    const reconstructed = entry.patch ? reconstructPatchText(entry.patch) : null
    const contents = target.sourceSide === 'left' ? reconstructed?.left : reconstructed?.right
    if (contents === null || contents === undefined) {
      throw new Error('GitHub did not provide editable text for this file.')
    }
    const path = target.sourceSide === 'left' ? entry.oldPath ?? entry.path : entry.path
    return readMemoryDocument({
      bytes: Buffer.from(contents, 'utf8'),
      target,
      displayPath: path,
      readOnly: true,
      gitOid: target.sourceSide === 'left' ? entry.baseSha : entry.headSha,
    })
  }
}

async function loadGithubRawDiff(source: DiffSource): Promise<{
  baseLabel: string
  headLabel: string
  files: GithubPullRequestFile[]
}> {
  if (isGithubSource(source)) {
    return fetchGithubRawDiff(source)
  }

  throw new Error('Expected a GitHub diff source.')
}

function buildGithubPatchSides(
  entry: Extract<ProviderEntryData, { kind: 'githubPullRequest' }>,
): { left: GithubSnapshotSource; right: GithubSnapshotSource } {
  const reconstructed = entry.patch
    ? reconstructPatchText(entry.patch)
    : null

  return {
    left: buildGithubPatchSnapshot(entry, 'left', reconstructed?.left ?? null),
    right: buildGithubPatchSnapshot(entry, 'right', reconstructed?.right ?? null),
  }
}

function buildGithubPatchSnapshot(
  entry: Extract<ProviderEntryData, { kind: 'githubPullRequest' }>,
  side: 'left' | 'right',
  text: string | null,
): GithubSnapshotSource {
  const ref = side === 'left' ? entry.leftLabel : entry.rightLabel
  const path = side === 'left' ? entry.oldPath ?? entry.path : entry.path
  const sideExists = side === 'left'
    ? entry.status !== 'added' && entry.status !== 'untracked'
    : entry.status !== 'deleted'

  if (!sideExists) {
    return missingSnapshot(entry, ref, path)
  }

  if (text === null) {
    if (entry.status === 'unsupported') {
      return {
        owner: entry.owner,
        repo: entry.repo,
        ref,
        path,
        sha: patchTextIdentity(ref, path, 'binary'),
        label: `${ref}:${path}`,
        exists: true,
        bytes: Uint8Array.from([0]),
        truncated: false,
        size: 1,
      }
    }

    return {
      owner: entry.owner,
      repo: entry.repo,
      ref,
      path,
      sha: null,
      label: `${ref}:${path}`,
      exists: true,
      bytes: null,
      truncated: false,
      size: null,
    }
  }

  return {
    owner: entry.owner,
    repo: entry.repo,
    ref,
    path,
    sha: patchTextIdentity(ref, path, text),
    label: `${ref}:${path}`,
    exists: true,
    bytes: null,
    text,
    truncated: false,
    size: text.length,
  }
}

function missingSnapshot(
  entry: Extract<ProviderEntryData, { kind: 'githubPullRequest' }>,
  ref: string,
  path: string,
): GithubSnapshotSource {
  return {
    owner: entry.owner,
    repo: entry.repo,
    ref,
    path,
    sha: ref,
    label: path,
    exists: false,
    bytes: null,
  }
}

function mapGithubFile(
  source: GithubProviderSource,
  file: GithubPullRequestFile,
): DiffEntry {
  return {
    id: githubEntryId(githubSourceId(source), file.filename, file.previousFilename ?? null),
    path: file.filename,
    oldPath: file.previousFilename ?? null,
    displayPath: displayPath(file.filename, file.previousFilename ?? null, file.status),
    status: file.status,
    leftSize: null,
    rightSize: null,
    capabilities: readOnlyEntryCapabilities(file.status === 'unsupported'),
  }
}

function githubEntryId(sourceId: string, path: string, oldPath: string | null) {
  return `github:${encodeURIComponent(sourceId)}:${encodeURIComponent(oldPath ?? '')}:${encodeURIComponent(path)}`
}

type GithubProviderSource = Extract<
  DiffSource,
  { kind: 'githubPullRequest' | 'githubCompare' | 'githubCommit' }
>

function isGithubSource(source: DiffSource): source is GithubProviderSource {
  return (
    source.kind === 'githubPullRequest' ||
    source.kind === 'githubCompare' ||
    source.kind === 'githubCommit'
  )
}

function githubSourceId(source: GithubProviderSource) {
  if (source.kind === 'githubPullRequest') {
    return `pr:${source.pullNumber}`
  }
  if (source.kind === 'githubCommit') {
    return `commit:${source.commitRef}`
  }

  const dots = source.notation === 'threeDot' ? '...' : '..'
  return `compare:${source.baseRef}${dots}${source.headRef}`
}

function displayPath(path: string, oldPath: string | null, status: DiffEntryStatus) {
  if ((status === 'renamed' || status === 'copied') && oldPath) {
    return `${oldPath} -> ${path}`
  }

  return path
}

/** `addedLines` are the numbers of the lines that are not from the file. */
export function reconstructPatchText(patch: string) {
  const left: string[] = []
  const right: string[] = []
  const addedLines = { left: [] as number[], right: [] as number[] }
  const lines = patch.split(/\r?\n/)
  let inHunk = false
  let wroteAnyHunk = false
  let lastLine: string | undefined
  let leftEnd = '\n'
  let rightEnd = '\n'

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      if (wroteAnyHunk) {
        addedLines.left.push(left.push(''))
        addedLines.right.push(right.push(''))
      }
      addedLines.left.push(left.push(line))
      addedLines.right.push(right.push(line))
      inHunk = true
      wroteAnyHunk = true
      continue
    }

    if (!inHunk) {
      continue
    }

    if (line.startsWith('\\ No newline')) {
      if (lastLine !== '+') leftEnd = ''
      if (lastLine !== '-') rightEnd = ''
      continue
    }
    lastLine = line[0]

    const content = line.slice(1)
    if (line.startsWith(' ')) {
      left.push(content)
      right.push(content)
    } else if (line.startsWith('-')) {
      left.push(content)
    } else if (line.startsWith('+')) {
      right.push(content)
    }
  }

  if (!wroteAnyHunk) {
    return null
  }

  return {
    left: left.join('\n') + leftEnd,
    right: right.join('\n') + rightEnd,
    addedLines,
  }
}

function patchTextIdentity(ref: string, path: string, text: string) {
  return `${ref}:${path}:${sha256(text)}`
}

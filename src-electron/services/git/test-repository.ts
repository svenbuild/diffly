import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach } from 'vitest'

// Real Git repositories in temporary folders, for tests only.
const execFileAsync = promisify(execFile)
const tempPaths: string[] = []

afterEach(async () => {
  for (const path of tempPaths.splice(0)) {
    await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}, 30000)

export async function makeTempDir(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix))
  tempPaths.push(path)
  return path
}

export async function createRepo() {
  const repoPath = await makeTempDir('diffly-git-')
  await git(repoPath, ['init', '-b', 'main'])
  // One file write instead of a git process per setting.
  await appendFile(join(repoPath, '.git', 'config'), '[user]\n\temail = test@example.com\n\tname = Test User\n')
  return repoPath
}

export async function commitFile(repoPath: string, relativePath: string, content: string) {
  const path = join(repoPath, relativePath)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  await git(repoPath, ['add', relativePath])
  await git(repoPath, ['commit', '-m', `Commit ${relativePath}`])
}

export async function git(repoPath: string, args: string[]) {
  return (await gitOutput(repoPath, args)).trim()
}

export async function gitOutput(repoPath: string, args: string[]) {
  const { stdout } = await execFileAsync('git', args, { cwd: repoPath, windowsHide: true })
  return stdout
}

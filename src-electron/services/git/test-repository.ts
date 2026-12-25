import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach } from 'vitest'

// Real Git repositories in temporary folders, for tests only.
const execFileAsync = promisify(execFile)
const tempPaths: string[] = []

afterEach(async () => {
  for (const path of tempPaths.splice(0)) {
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}, 30000)

export async function makeTempDir(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix))
  tempPaths.push(path)
  return path
}

export async function createRepo() {
  const repoPath = await makeTempDir('diffly-git-')
  await git(repoPath, ['init'])
  await git(repoPath, ['checkout', '-b', 'main'])
  await git(repoPath, ['config', 'user.email', 'test@example.com'])
  await git(repoPath, ['config', 'user.name', 'Test User'])
  return repoPath
}

export async function commitFile(repoPath: string, relativePath: string, content: string) {
  await writeFile(join(repoPath, relativePath), content)
  await git(repoPath, ['add', relativePath])
  await git(repoPath, ['commit', '-m', `Commit ${relativePath}`])
}

export async function git(repoPath: string, args: string[]) {
  const { stdout } = await execFileAsync('git', args, { cwd: repoPath, windowsHide: true })
  return stdout.trim()
}

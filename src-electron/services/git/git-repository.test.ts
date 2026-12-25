import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateGitRepository } from './git-repository'
import { commitFile, createRepo, git, makeTempDir } from './test-repository'

describe('validateGitRepository', () => {
  it('validates a normal repository', async () => {
    const repoPath = await createRepo()
    await commitFile(repoPath, 'tracked.txt', 'base\n')

    const result = await validateGitRepository(repoPath)

    expect(result.valid).toBe(true)
    expect(await realpath(resolve(result.repositoryRoot!))).toBe(await realpath(resolve(repoPath)))
    expect(result.currentBranch).toBe('main')
    expect(result.headSha).toMatch(/^[0-9a-f]{40}$/)
    expect(result.isBare).toBe(false)
  })

  it('validates an initial repository without HEAD', async () => {
    const repoPath = await createRepo()

    const result = await validateGitRepository(repoPath)

    expect(result.valid).toBe(true)
    expect(await realpath(resolve(result.repositoryRoot!))).toBe(await realpath(resolve(repoPath)))
    expect(result.currentBranch).toBeNull()
    expect(result.headSha).toBeNull()
    expect(result.isBare).toBe(false)
  })

  it('rejects bare repositories', async () => {
    const repoPath = await makeTempDir('diffly-git-repository-bare-')
    await git(process.cwd(), ['init', '--bare', repoPath])

    const result = await validateGitRepository(repoPath)

    expect(result.valid).toBe(false)
    expect(result.isBare).toBe(true)
    expect(result.error).toBe('Bare Git repositories are not supported.')
  })
})

import { randomBytes } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export async function replaceFile(tempPath: string, filePath: string) {
  try {
    await rename(tempPath, filePath)
    return
  } catch (error) {
    if (!isWindowsReplaceError(error)) {
      throw error
    }
  }

  // The old file moves aside instead of being deleted, so it can come back if
  // the new one still cannot take its place.
  const keptPath = join(dirname(filePath), `.diffly-kept-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
  try {
    await rename(filePath, keptPath)
  } catch (error) {
    if (!isNotFound(error)) throw error
    await rename(tempPath, filePath)
    return
  }
  try {
    await rename(tempPath, filePath)
  } catch (error) {
    try {
      await rename(keptPath, filePath)
    } catch {
      throw new Error(`The file could not be replaced. Its previous version is next to it as ${basename(keptPath)}.`, { cause: error })
    }
    throw error
  }
  await rm(keptPath, { force: true }).catch(() => undefined)
}

function isWindowsReplaceError(error: unknown) {
  if (process.platform !== 'win32' || !error || typeof error !== 'object') {
    return false
  }

  const code = 'code' in error ? error.code : null
  return code === 'EPERM' || code === 'EACCES' || code === 'EEXIST'
}

function isNotFound(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

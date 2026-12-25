export const ROOT_GROUP = '__root__'

export function getParentPath(relativePath: string) {
  const normalized = relativePath.replaceAll('\\', '/')
  const lastSlash = normalized.lastIndexOf('/')

  if (lastSlash === -1) {
    return ROOT_GROUP
  }

  return normalized.slice(0, lastSlash)
}

export function normalizeSelectionPath(path: string) {
  return path.replaceAll('\\', '/').replace(/\/+$/, '').toLocaleLowerCase()
}

// Keeps the drive prefix, e.g. "C:\Users\me\Documents\Projects\Repo" -> "C:\...\Projects\Repo".
// Used for compact display of full filesystem paths (recents, headers).
export function compactMiddlePath(path: string, tailSegments = 3) {
  const parts = path.split(/[\\/]+/).filter(Boolean)

  if (parts.length <= tailSegments + 1) {
    return path
  }

  const root = /^[A-Za-z]:$/.test(parts[0]) ? `${parts[0]}\\` : ''
  return `${root}...\\${parts.slice(-tailSegments).join('\\')}`
}

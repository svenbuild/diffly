import type { CreateDiffSessionResponse } from '../types'

let running = 0
let started = 0

/**
 * Runs a request that returns a refreshed session. `latest` is false when another
 * one overlapped: the snapshot can then miss that change, so refresh once more.
 */
export async function requestRefreshedSession(request: () => Promise<CreateDiffSessionResponse>) {
  const startedAlone = running === 0
  const id = ++started
  running += 1
  try {
    const session = await request()
    return { session, latest: startedAlone && id === started }
  } finally {
    running -= 1
  }
}

/** For changes: the returned session if it can replace the refresh that follows, else undefined. */
export async function changeSession(change: () => Promise<CreateDiffSessionResponse>) {
  const { session, latest } = await requestRefreshedSession(change)
  return latest ? session : undefined
}

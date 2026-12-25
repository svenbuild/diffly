import { describe, expect, it } from 'vitest'
import type { CreateDiffSessionResponse } from '../types'
import { changeSession, requestRefreshedSession } from './session-refresh'

const session = { sessionId: 's', entries: [] } as unknown as CreateDiffSessionResponse

function deferred() {
  let resolve!: (value: CreateDiffSessionResponse) => void
  let reject!: (error: Error) => void
  const promise = new Promise<CreateDiffSessionResponse>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('changeSession', () => {
  it('returns the session of a change that ran alone', async () => {
    expect(await changeSession(async () => session)).toBe(session)
  })

  it('returns no session when two changes overlap, in either order of completion', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const requests = [deferred(), deferred()]
      const results = requests.map((request) => changeSession(() => request.promise))
      for (const index of order) {
        requests[index]!.resolve(session)
        expect(await results[index]).toBeUndefined()
      }
    }
  })

  it('returns no session when a refresh was running or ran during the change', async () => {
    const refresh = deferred()
    const runningRefresh = requestRefreshedSession(() => refresh.promise)
    expect(await changeSession(async () => session)).toBeUndefined()
    refresh.resolve(session)
    await runningRefresh

    const change = deferred()
    const result = changeSession(() => change.promise)
    await requestRefreshedSession(async () => session)
    change.resolve(session)
    expect(await result).toBeUndefined()
  })

  it('passes errors on and works again afterwards', async () => {
    await expect(changeSession(async () => { throw new Error('STALE_DOCUMENT') })).rejects.toThrow('STALE_DOCUMENT')
    expect(await changeSession(async () => session)).toBe(session)
  })
})

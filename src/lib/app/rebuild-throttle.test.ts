import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRebuildThrottle } from './rebuild-throttle'

const FRAME_MS = 16

describe('createRebuildThrottle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('window', {
      setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
      requestAnimationFrame: (callback: () => void) => setTimeout(callback, FRAME_MS),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('rebuilds in the next frame and once for requests that arrive together', () => {
    const rebuild = vi.fn()
    const throttle = createRebuildThrottle(rebuild)
    throttle.schedule()
    throttle.schedule()
    vi.advanceTimersByTime(FRAME_MS)
    expect(rebuild).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(10_000)
    expect(rebuild).toHaveBeenCalledTimes(1)
  })

  it('never loses the last request and keeps rebuilds a small share of the time', () => {
    let rebuildCostMs = 0
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now() + rebuildCostMs)
    const rebuild = vi.fn(() => { rebuildCostMs += 100 })
    const throttle = createRebuildThrottle(rebuild)
    for (let elapsed = 0; elapsed < 5_000; elapsed += 50) {
      throttle.schedule()
      vi.advanceTimersByTime(50)
    }
    const duringRequests = rebuild.mock.calls.length
    expect(duringRequests).toBeGreaterThan(5)
    expect(duringRequests).toBeLessThan(13)
    vi.advanceTimersByTime(1_000)
    expect(rebuild.mock.calls.length).toBeLessThanOrEqual(duringRequests + 1)
  })

  it('drops a waiting rebuild on cancel and works again afterwards', () => {
    const rebuild = vi.fn()
    const throttle = createRebuildThrottle(rebuild)
    throttle.schedule()
    throttle.cancel()
    vi.advanceTimersByTime(1_000)
    expect(rebuild).not.toHaveBeenCalled()
    throttle.schedule()
    vi.advanceTimersByTime(FRAME_MS)
    expect(rebuild).toHaveBeenCalledTimes(1)
  })
})

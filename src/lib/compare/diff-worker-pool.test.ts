import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppearanceSettings } from '../theme'
import type { CompareViewerSettings } from '../types'

const library = vi.hoisted(() => {
  const pools: FakePool[] = []

  class FakePool {
    stats = { managerState: 'initialized', workersFailed: false, busyWorkers: 0, queuedTasks: 0 }
    subscribers = new Set<(stats: unknown) => void>()
    terminated = false
    themeSubscribers = new Set<unknown>()
    diffCache = new Map<string, unknown>()
    worker: EventTarget
    optionChanges: Array<{ options: { theme: unknown }; resolve: () => void; reject: (error: Error) => void }> = []

    constructor(options: { workerFactory: () => EventTarget }, public renderOptions: unknown) {
      this.worker = options.workerFactory()
      pools.push(this)
    }
    getStats() { return this.stats }
    subscribeToStatChanges(callback: (stats: unknown) => void) {
      this.subscribers.add(callback)
      callback(this.stats)
      return () => this.subscribers.delete(callback)
    }
    setRenderOptions(options: { theme: unknown }) {
      return new Promise<void>((resolve, reject) => this.optionChanges.push({ options, resolve, reject }))
    }
    inspectCaches() { return { diffCache: this.diffCache } }
    evictDiffFromCache(key: string) { return this.diffCache.delete(key) }
    terminate() { this.terminated = true }
  }

  return { pools, FakePool }
})

vi.mock('@pierre/diffs/worker', () => ({ WorkerPoolManager: library.FakePool }))
vi.mock('@pierre/diffs/worker/worker.js?worker', () => ({ default: EventTarget }))
vi.mock('../theme/pierre', () => ({ resolvePierreDiffTheme: (theme: string) => ({ light: `${theme}-light`, dark: `${theme}-dark` }) }))

const VIEWER = {
  syntaxMode: 'shiki', lineDiffType: 'word', maxLineDiffLength: 1000,
  tokenizeMaxLineLength: 1000, tokenizeMaxLength: 100000, preferredHighlighter: 'shiki-js',
} as CompareViewerSettings
const theme = (name: string) => name as unknown as AppearanceSettings
const { pools } = library
let open: typeof import('./diff-worker-pool').openDiffWorkerPool
let lifetime = 0
let sizeLimit = 0

function openView(viewer: Partial<CompareViewerSettings> = {}, name = 'a') {
  return open({ ...VIEWER, ...viewer }, theme(name), () => undefined)
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  pools.length = 0
  const module = await import('./diff-worker-pool')
  open = module.openDiffWorkerPool
  lifetime = module.IDLE_POOL_LIFETIME_MS
  sizeLimit = module.IDLE_POOL_SIZE_LIMIT
})
afterEach(() => vi.useRealTimers())

describe('openDiffWorkerPool', () => {
  it('gives the next view the same pool while the options are equal', () => {
    const first = openView()
    first.release()
    expect(openView().manager).toBe(first.manager)
    expect(pools).toHaveLength(1)
    expect(pools[0]!.terminated).toBe(false)
  })

  it.each([
    ['theme', {}, 'b'],
    ['line diff type', { lineDiffType: 'char' }, 'a'],
    ['syntax mode', { syntaxMode: 'plain' }, 'a'],
    ['highlighter engine', { preferredHighlighter: 'shiki-wasm' }, 'a'],
    ['length limit', { tokenizeMaxLength: 10 }, 'a'],
  ])('starts a new pool after a change of the %s', (_name, viewer, name) => {
    openView().release()
    openView(viewer as Partial<CompareViewerSettings>, name)
    expect(pools).toHaveLength(2)
    expect(pools[0]!.terminated).toBe(true)
  })

  it('never shares a pool between two open views and keeps only that of the last one', () => {
    const compare = openView()
    const preview = openView()
    expect(preview.manager).not.toBe(compare.manager)
    preview.release()
    expect(pools.map((pool) => pool.terminated)).toEqual([false, true])
    compare.release()
    expect(openView().manager).toBe(compare.manager)
  })

  it('replaces a pool with a crashed worker', () => {
    openView().release()
    pools[0]!.worker.dispatchEvent(new Event('error'))
    openView()
    expect(pools).toHaveLength(2)
  })

  it('ends the idle pool after its lifetime, but not while a view uses it', () => {
    openView().release()
    vi.advanceTimersByTime(lifetime - 1)
    const second = openView()
    vi.advanceTimersByTime(lifetime * 2)
    expect(pools[0]!.terminated).toBe(false)
    second.release()
    vi.advanceTimersByTime(lifetime)
    expect(pools[0]!.terminated).toBe(true)
    openView()
    expect(pools).toHaveLength(2)
  })

  it('changes the options of an open pool and reuses it with the new ones', async () => {
    const view = openView()
    view.setOptions(VIEWER, theme('a'))
    expect(pools[0]!.optionChanges).toHaveLength(0)
    view.setOptions(VIEWER, theme('b'))
    expect(pools[0]!.optionChanges[0]!.options.theme).toEqual({ light: 'b-light', dark: 'b-dark' })
    pools[0]!.optionChanges[0]!.resolve()
    await Promise.resolve()
    view.release()
    expect(openView({}, 'b').manager).toBe(view.manager)
  })

  it('does not reuse a pool whose option change is unfinished, outdated or failed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const unfinished = openView()
    unfinished.setOptions(VIEWER, theme('b'))
    unfinished.setOptions(VIEWER, theme('a'))
    pools[0]!.optionChanges[0]!.resolve()
    await Promise.resolve()
    unfinished.release()
    const failed = openView()
    expect(failed.manager).not.toBe(unfinished.manager)
    failed.setOptions(VIEWER, theme('b'))
    pools[1]!.optionChanges[0]!.reject(new Error('no theme'))
    await vi.advanceTimersByTimeAsync(0)
    failed.release()
    expect(openView({}, 'b').manager).not.toBe(failed.manager)
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })

  it('keeps only the newest colored diffs for the next view', () => {
    const view = openView()
    const side = [{ children: [{ value: 'x'.repeat(sizeLimit / 4 - 10) }] }]
    for (const key of ['old', 'newer', 'newest']) {
      pools[0]!.diffCache.set(key, { result: { code: { additionLines: side, deletionLines: side } } })
    }
    view.release()
    expect([...pools[0]!.diffCache.keys()]).toEqual(['newer', 'newest'])
  })

  it('does not reuse a pool after a failed change, even if a later one is reported as done', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const view = openView()
    for (const name of ['b', 'a']) {
      view.setOptions(VIEWER, theme(name))
      const change = pools[0]!.optionChanges.at(-1)!
      if (name === 'b') change.reject(new Error('no theme'))
      else change.resolve()
      await vi.advanceTimersByTimeAsync(0)
    }
    view.release()
    expect(openView().manager).not.toBe(view.manager)
    error.mockRestore()
  })

  it('does not reuse a pool after changes that overlapped', async () => {
    const view = openView()
    for (const name of ['b', 'c', 'b']) view.setOptions(VIEWER, theme(name))
    for (const { resolve } of pools[0]!.optionChanges) resolve()
    await vi.advanceTimersByTimeAsync(0)
    view.release()
    expect(openView({}, 'b').manager).not.toBe(view.manager)
  })

  it.each([
    ['works or hangs', { busyWorkers: 1 }],
    ['has waiting tasks', { queuedTasks: 1 }],
    ['still starts', { managerState: 'initializing' }],
    ['failed to start', { workersFailed: true }],
  ])('ends a pool at once that %s when its view closes', (_name, stats) => {
    const view = openView()
    Object.assign(pools[0]!.stats, stats)
    view.release()
    expect(pools[0]!.terminated).toBe(true)
  })

  it('forgets everything the closed view left registered', () => {
    const view = openView()
    pools[0]!.themeSubscribers.add({ onThemeChange() { throw new Error('not registered') } })
    view.release()
    expect(openView().manager).toBe(view.manager)
    expect(pools[0]!.themeSubscribers.size).toBe(0)
  })

  it('reports the numbers only to the open view', () => {
    const onStats = vi.fn()
    const view = open(VIEWER, theme('a'), onStats)
    expect(onStats).toHaveBeenCalledOnce()
    view.release()
    expect(pools[0]!.subscribers.size).toBe(0)
  })
})

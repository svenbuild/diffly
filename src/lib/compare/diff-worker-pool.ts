import {
  WorkerPoolManager,
  type WorkerInitializationRenderOptions,
  type WorkerStats,
} from '@pierre/diffs/worker'
import DiffsWorker from '@pierre/diffs/worker/worker.js?worker'
import type { AppearanceSettings } from '../theme'
import { resolvePierreDiffTheme } from '../theme/pierre'
import type { CompareViewerSettings } from '../types'
import { resolveDiffWorkerPoolSize } from './diff-concurrency'

const DIFF_RENDER_CACHE_SIZE = 100
/** Long enough for a look at the setup screen or a normal edit. */
export const IDLE_POOL_LIFETIME_MS = 5 * 60 * 1000
/** Characters and nodes of the colored lines that wait for the next view: about 5,000 lines of code. */
export const IDLE_POOL_SIZE_LIMIT = 250_000

interface ColoredNode {
  value?: string
  children?: ColoredNode[]
}

interface Pool {
  manager: WorkerPoolManager
  /** What the cached colors were made with. Empty while a change is on its way. */
  optionsKey: string
  /** A worker crashed, or it is not certain that all workers use the same options. */
  broken: boolean
}

// A pool belongs to one view at a time. The one of the last open view waits here for the next.
let openViews = 0
let idle: { pool: Pool; timer: ReturnType<typeof setTimeout> } | null = null

function renderOptions(viewer: CompareViewerSettings, appearance: AppearanceSettings): WorkerInitializationRenderOptions {
  return {
    theme: resolvePierreDiffTheme(appearance),
    useTokenTransformer: viewer.syntaxMode === 'shiki',
    lineDiffType: viewer.lineDiffType,
    maxLineDiffLength: viewer.maxLineDiffLength,
    tokenizeMaxLineLength: viewer.tokenizeMaxLineLength,
    preferredHighlighter: viewer.preferredHighlighter,
  }
}

function startPool(options: WorkerInitializationRenderOptions, optionsKey: string): Pool {
  const pool = { optionsKey, broken: false } as Pool
  pool.manager = new WorkerPoolManager({
    workerFactory: () => {
      const worker = new DiffsWorker()
      worker.addEventListener('error', () => { pool.broken = true })
      return worker
    },
    poolSize: resolveDiffWorkerPoolSize(),
    totalASTLRUCacheSize: DIFF_RENDER_CACHE_SIZE,
  }, options)
  return pool
}

function dropIdlePool() {
  if (!idle) return
  clearTimeout(idle.timer)
  idle.pool.manager.terminate()
  idle = null
}

function sizeOf(node: ColoredNode | undefined): number {
  if (!node) return 0
  return (node.children ?? []).reduce((size, child) => size + sizeOf(child), 1 + (node.value?.length ?? 0))
}

/** Keeps the newest colored diffs. Every saved edit leaves a version that nobody opens again. */
function trimCache(manager: WorkerPoolManager) {
  const { diffCache } = manager.inspectCaches()
  let size = 0
  for (const [key, { result }] of Array.from(diffCache).reverse()) {
    // Older ones go without being counted once the limit is reached.
    if (size <= IDLE_POOL_SIZE_LIMIT) {
      const { additionLines, deletionLines } = result.code
      size += sizeOf({ children: additionLines }) + sizeOf({ children: deletionLines })
    }
    if (size > IDLE_POOL_SIZE_LIMIT) manager.evictDiffFromCache(key)
  }
}

/** Whether all workers wait for work. A task that still runs could fill the cache later or hang. */
function isAtRest({ manager, broken }: Pool) {
  const { managerState, workersFailed, busyWorkers, queuedTasks } = manager.getStats()
  return !broken && managerState === 'initialized' && !workersFailed && busyWorkers === 0 && queuedTasks === 0
}

/** The idle pool if it would color like a new one. */
function takeIdlePool(optionsKey: string) {
  if (!idle) return null
  const { pool, timer } = idle
  if (pool.optionsKey !== optionsKey || pool.broken) {
    dropIdlePool()
    return null
  }
  clearTimeout(timer)
  idle = null
  return pool
}

/** Workers and colored diffs for one compare view. They stay a while for the next view after `release`. */
export function openDiffWorkerPool(
  viewer: CompareViewerSettings,
  appearance: AppearanceSettings,
  onStats: (stats: WorkerStats) => void,
) {
  const options = renderOptions(viewer, appearance)
  // A running pool cannot change its highlighter engine, and it keeps the colors of files
  // that a new length limit would leave plain. So both stay as they were at the start.
  const { preferredHighlighter } = options
  const { tokenizeMaxLength } = viewer
  const keyOf = (value: WorkerInitializationRenderOptions) =>
    JSON.stringify([value, tokenizeMaxLength])
  let requestedKey = keyOf(options)
  const pool = takeIdlePool(requestedKey) ?? startPool(options, requestedKey)
  const { manager } = pool
  openViews += 1
  const unsubscribeStats = manager.subscribeToStatChanges(onStats)

  return {
    manager,
    setOptions(nextViewer: CompareViewerSettings, nextAppearance: AppearanceSettings) {
      const next = { ...renderOptions(nextViewer, nextAppearance), preferredHighlighter }
      const nextKey = keyOf(next)
      if (nextKey === requestedKey) return
      requestedKey = nextKey
      // The library may call a change done because of another one that is still open or failed.
      if (pool.optionsKey === '') pool.broken = true
      pool.optionsKey = ''
      manager.setRenderOptions(next).then(() => {
        pool.optionsKey = nextKey
      }).catch((error) => {
        pool.broken = true
        console.error('Unable to update Pierre diff worker options', error)
      })
    },
    /** Call after the clean up of everything that was rendered with the pool. */
    release() {
      unsubscribeStats()
      openViews -= 1
      if (openViews > 0 || !isAtRest(pool)) {
        manager.terminate()
        return
      }
      // A folder view leaves files registered that arrived before the workers were ready.
      // The next change of the theme would call them.
      manager['themeSubscribers'].clear()
      trimCache(manager)
      idle = { pool, timer: setTimeout(dropIdlePool, IDLE_POOL_LIFETIME_MS) }
    },
  }
}

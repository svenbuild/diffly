// Pause after a rebuild, as a multiple of what that rebuild cost including the
// frame it caused. Keeps repeated rebuilds of a growing list to a fixed share
// of the time instead of letting them add up quadratically.
const PAUSE_FACTOR = 4

/** Runs `rebuild` for the first request at once and spaces out later ones. */
export function createRebuildThrottle(rebuild: () => void) {
  let requested = false
  let running = false
  let generation = 0

  function run() {
    if (!requested) {
      running = false
      return
    }

    const runGeneration = generation
    const startedAt = performance.now()
    requested = false
    running = true
    // Queued before the rebuild, so that a failing one does not stop later ones.
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        const pauseMs = (performance.now() - startedAt) * PAUSE_FACTOR
        window.setTimeout(() => {
          if (runGeneration === generation) {
            run()
          }
        }, pauseMs)
      }, 0)
    })
    rebuild()
  }

  return {
    schedule() {
      requested = true
      if (!running) {
        running = true
        const runGeneration = generation
        window.requestAnimationFrame(() => {
          if (runGeneration === generation) {
            run()
          }
        })
      }
    },
    /** Drops a waiting rebuild. */
    cancel() {
      generation += 1
      requested = false
      running = false
    },
  }
}

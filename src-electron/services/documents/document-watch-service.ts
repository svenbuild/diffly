import { watch, type FSWatcher } from 'node:fs'

const WATCH_DEBOUNCE_MS = 120
const MISSING_FILE_RETRY_MS = 1000

interface WatchRecord {
  sessionId: string
  watcher: FSWatcher | null
  timeout: NodeJS.Timeout | null
}

export class DocumentWatchService {
  private readonly watches = new Map<string, WatchRecord>()

  watch(id: string, sessionId: string, path: string, onChange: () => void) {
    this.unwatch(id)
    const start = () => {
      const watcher = watch(path, { persistent: false }, () => {
        if (record.timeout !== null) clearTimeout(record.timeout)
        record.timeout = setTimeout(() => {
          record.timeout = null
          renew()
          onChange()
        }, WATCH_DEBOUNCE_MS)
      })
      // On Windows the watcher fails when the folder of the file is deleted.
      watcher.on('error', () => {
        watcher.close()
        if (record.timeout === null && this.watches.get(id) === record) retryLater()
      })
      return watcher
    }
    // A save replaces the file, and outside Windows the watcher stays with the old one.
    const renew = (): boolean => {
      const previous = record.watcher
      try {
        record.watcher = start()
      } catch {
        // The file is missing. Look for it until it is there.
        retryLater()
        return false
      }
      previous?.close()
      return true
    }
    const retryLater = () => {
      record.timeout = setTimeout(() => {
        record.timeout = null
        if (renew()) onChange()
      }, MISSING_FILE_RETRY_MS)
    }
    const record: WatchRecord = { sessionId, watcher: null, timeout: null }
    this.watches.set(id, record)
    renew()
  }

  unwatch(id: string) {
    const record = this.watches.get(id)
    if (!record) return
    if (record.timeout !== null) clearTimeout(record.timeout)
    record.watcher?.close()
    this.watches.delete(id)
  }

  unwatchSession(sessionId: string) {
    for (const [id, record] of this.watches) {
      if (record.sessionId === sessionId) this.unwatch(id)
    }
  }

  dispose() {
    for (const id of this.watches.keys()) this.unwatch(id)
  }
}

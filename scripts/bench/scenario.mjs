// Runs one scenario once against one build and prints one JSON line.
// Usage: node scripts/bench/scenario.mjs <scenario> <appDir> <dataDir>
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { writeFolderFixture, writeLargeFileFixture } from './fixtures.mjs'
import { launchHeadlessBrowser, startHeadlessApp } from './headless-app.mjs'

const LARGE_FOLDER = { files: 10_000, changed: 3_000, oneSided: 200 }
const FOLDER = { files: 3_000, changed: 1_000, oneSided: 60 }

const scenarios = {
  // Compare two versions of a large source file (about 1 MB).
  'large-file': {
    prepare: (data) => writeLargeFileFixture(join(data, 'files'), { lineCount: 35_000, ratio: 0.03 }),
    session: fileSession,
    measure: measureFileCompare,
  },
  // The same, but with a third of all lines rewritten.
  'heavy-file': {
    prepare: (data) => writeLargeFileFixture(join(data, 'files'), { lineCount: 10_000, ratio: 0.3 }),
    session: fileSession,
    measure: measureFileCompare,
  },
  // Compare two folders with 10,000 files each, 3,200 of them different.
  folder: {
    prepare: (data) => prepareFolders(data, LARGE_FOLDER),
    env: folderEnv,
    measure: measureFolderCompare,
  },
  // Three searches one after the other in a comparison with 1,060 changed files.
  search: {
    prepare: (data) => prepareFolders(data, FOLDER),
    env: folderEnv,
    measure: measureSearches,
  },
  // Open the diff statistics, which cover every changed file of that comparison.
  statistics: {
    prepare: (data) => prepareFolders(data, FOLDER),
    env: folderEnv,
    measure: measureStatistics,
  },
  // Search in a git working tree with 600 files, 60 of them modified.
  'git-search': {
    prepare: prepareGitRepository,
    env: ({ repository }) => ({ DIFFLY_E2E_GIT: repository }),
    measure: measureSearches,
  },
  startup: {
    prepare: () => ({}),
    env: () => ({ DIFFLY_STARTUP_PROFILE: '1' }),
    session: () => ({ ...fileSession({ left: import.meta.filename, right: import.meta.filename }) }),
    measure: measureStartup,
  },
}

const [scenarioName, appDir, dataDir] = process.argv.slice(2)
const scenario = scenarios[scenarioName]
if (!scenario || !appDir || !dataDir) {
  console.error(`Usage: scenario.mjs <${Object.keys(scenarios).join('|')}> <appDir> <dataDir>`)
  process.exit(2)
}

const fixture = await scenario.prepare(dataDir)
if (process.argv.includes('--prepare')) process.exit(0)

const runDir = join(dataDir, `run-${process.pid}`)
const log = console.log
console.log = () => undefined
const app = await startHeadlessApp({
  appDir,
  userDataDir: join(runDir, 'user-data'),
  env: scenario.env?.(fixture),
})
if (scenario.session) {
  await app.invoke('diffly:saveSessionState', { session: scenario.session(fixture) })
}
const { browser, close } = await launchHeadlessBrowser(join(runDir, 'browser'))
try {
  const context = await browser.newContext({ viewport: { width: 1480, height: 920 } })
  const page = await context.newPage()
  page.setDefaultTimeout(110_000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(installPageTimers)
  const metrics = await scenario.measure(page, app.url)
  if (errors.length > 0) throw new Error(errors.join('\n'))
  log(JSON.stringify(metrics))
} finally {
  await close()
  await app.close()
  await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
process.exit(0)

function installPageTimers() {
  const bench = { blockedMs: 0, longestMs: 0 }
  window.__bench = bench
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      bench.blockedMs += entry.duration
      bench.longestMs = Math.max(bench.longestMs, entry.duration)
    }
  }).observe({ entryTypes: ['longtask'] })
  bench.frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)))
  bench.until = async (condition) => {
    while (!condition()) await new Promise((resolve) => setTimeout(resolve, 4))
    return performance.now()
  }
  bench.diffRows = () => document.querySelector('diffs-container')
    ?.shadowRoot?.querySelectorAll('pre code [data-line]').length ?? 0
}

async function measureFileCompare(page, url) {
  await page.goto(url)
  const button = page.locator('.setup-launcher button').filter({ hasText: /^\s*Compare\s*$/ })
  await button.waitFor()
  await button.isEnabled()
  await page.waitForTimeout(1500)
  const timing = await button.evaluate(async (element) => {
    const bench = window.__bench
    bench.blockedMs = 0
    bench.longestMs = 0
    const start = performance.now()
    element.click()
    await bench.until(() => bench.diffRows() > 0)
    await bench.frame()
    await bench.frame()
    const shownMs = performance.now() - start
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { shownMs, blockedMs: bench.blockedMs, rows: bench.diffRows() }
  })
  return { ...timing, ...await pageSize(page) }
}

async function measureFolderCompare(page, url) {
  await page.goto(url)
  const timing = await page.evaluate(async () => {
    const bench = window.__bench
    const state = () => window.__difflyE2E?.getState()
    const start = await bench.until(() => state()?.screen === 'compare')
    bench.blockedMs = 0
    bench.longestMs = 0
    const done = await bench.until(() => state().directoryEntries > 0 && !state().loading)
    await bench.until(() => bench.diffRows() > 0)
    await bench.frame()
    const shown = performance.now()
    return {
      doneMs: done - start,
      shownMs: shown - start,
      blockedMs: bench.blockedMs,
      entries: state().directoryEntries,
      selected: state().selectedRelativePath,
    }
  })
  return { ...timing, ...await pageSize(page) }
}

async function measureSearches(page, url) {
  await openFolderCompare(page, url)
  await page.keyboard.press('Control+Shift+F')
  await page.locator('.workspace-search-panel input').first().waitFor()
  const metrics = {}
  for (const [name, text] of [['firstMs', 'nothing like this'], ['refinedMs', 'vector'], ['manyMs', 'const']]) {
    const result = await page.evaluate(async (query) => {
      const bench = window.__bench
      const input = document.querySelector('.workspace-search-panel input')
      const summary = () => document.querySelector('.workspace-search-summary').textContent.trim()
      const start = performance.now()
      input.value = query
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await bench.until(() => summary().startsWith('Searching'))
      const done = await bench.until(() => summary().endsWith('results'))
      return { ms: done - start, results: Number.parseInt(summary(), 10) }
    }, text)
    metrics[name] = result.ms
    metrics[`${name}Results`] = result.results
  }
  return metrics
}

async function measureStatistics(page, url) {
  await openFolderCompare(page, url)
  const timing = await page.evaluate(async () => {
    const bench = window.__bench
    const calculating = () => document.querySelector('.diff-stats-progress') !== null
    const total = (name) => Number(document.querySelector(`.sidebar-metric-list .metric-${name}`).textContent.replaceAll(',', ''))
    bench.blockedMs = 0
    const start = performance.now()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }))
    await bench.until(calculating)
    const done = await bench.until(() => !calculating())
    return { readyMs: done - start, blockedMs: bench.blockedMs, additions: total('additions'), deletions: total('deletions') }
  })
  return { ...timing, ...await pageSize(page) }
}

async function openFolderCompare(page, url) {
  await page.goto(url)
  await page.evaluate(() => window.__bench.until(() => {
    const state = window.__difflyE2E?.getState()
    return state?.directoryEntries > 0 && !state.loading
  }))
  await page.waitForTimeout(800)
}

async function measureStartup(page, url) {
  await page.goto(url)
  const ready = await page.waitForFunction(() => {
    const profile = window.__difflyStartupProfile
    return profile?.ready ? profile.readyAtMs : null
  })
  const scripts = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter((entry) => entry.name.endsWith('.js'))
    .reduce((total, entry) => total + entry.decodedBodySize, 0))
  return { readyMs: await ready.jsonValue(), scriptBytes: scripts, ...await pageSize(page) }
}

async function pageSize(page) {
  const session = await page.context().newCDPSession(page)
  await session.send('Performance.enable')
  await session.send('HeapProfiler.collectGarbage')
  const { metrics } = await session.send('Performance.getMetrics')
  const value = (name) => metrics.find((metric) => metric.name === name)?.value ?? 0
  return { heapBytes: value('JSHeapUsedSize'), domNodes: value('Nodes') }
}

function fileSession({ left, right }) {
  return {
    mode: 'file',
    setupMode: 'local',
    ignoreWhitespace: false,
    ignoreCase: false,
    checkForUpdatesOnLaunch: false,
    leftPane: filePane(left),
    rightPane: filePane(right),
  }
}

function filePane(path) {
  return {
    currentPath: dirname(path),
    history: [dirname(path)],
    historyIndex: 0,
    selectedTargetPath: path,
    selectedTargetKind: 'file',
  }
}

function folderEnv({ left, right }) {
  return { DIFFLY_E2E_LEFT: left, DIFFLY_E2E_RIGHT: right }
}

function prepareFolders(data, folder) {
  return writeFolderFixture(join(data, `folder-${folder.files}-${folder.changed}`), folder)
}

async function prepareGitRepository(data) {
  const repository = join(data, 'git-repository')
  if (existsSync(join(data, 'git-repository.complete'))) return { repository }
  const { left, right } = await writeFolderFixture(join(data, 'git-files'), {
    files: 600, changed: 60, oneSided: 0, seed: 5,
  })
  await rm(repository, { recursive: true, force: true })
  await mkdir(repository, { recursive: true })
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Bench', '-c', 'user.email=bench@example.com', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: repository, windowsHide: true, stdio: 'ignore' })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  await cp(left, repository, { recursive: true })
  git('add', '.')
  git('commit', '-q', '-m', 'first')
  await cp(right, repository, { recursive: true, force: true })
  await writeFile(join(data, 'git-repository.complete'), '')
  return { repository }
}

// Compares two builds of the app, alternating between them.
// Usage: node scripts/bench/run.mjs --before <appDir> --after <appDir> [--runs 10] [--data <dir>] [--out <file>] [--skip-warmup] <scenario...>
// An appDir holds `package.json` and the `out` folder of `npm run build`.
import { spawn } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { availableParallelism, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    before: { type: 'string' },
    after: { type: 'string', default: '.' },
    runs: { type: 'string', default: '10' },
    data: { type: 'string', default: join(tmpdir(), 'diffly-bench') },
    out: { type: 'string' },
    'skip-warmup': { type: 'boolean', default: false },
  },
})
if (!values.before || positionals.length === 0) {
  console.error('Usage: run.mjs --before <appDir> --after <appDir> [--runs 10] <scenario...>')
  process.exit(2)
}

const script = join(import.meta.dirname, 'scenario.mjs')
console.log(`Node ${process.version}, ${availableParallelism()} logical cores, browser ${process.env.DIFFLY_BENCH_BROWSER}`)
for (const scenario of positionals) {
  const samples = { before: [], after: [] }
  await run(scenario, values.after, ['--prepare'])
  // One run that does not count per build: nobody pays alone for new input files.
  if (!values['skip-warmup']) {
    for (const side of ['before', 'after']) await run(scenario, values[side])
  }
  for (let index = 0; index < Number(values.runs); index += 1) {
    // Swap the order every time, so that neither side always runs on a warm cache.
    for (const side of index % 2 === 0 ? ['before', 'after'] : ['after', 'before']) {
      const metrics = JSON.parse(await run(scenario, values[side]))
      samples[side].push(metrics)
      const [expected, actual] = [samples.before[0] ?? metrics, metrics].map(({ result }) => JSON.stringify(result))
      if (actual !== expected) throw new Error(`${scenario}: different results, ${expected} and ${actual}`)
      if (values.out) await appendFile(values.out, `${JSON.stringify({ scenario, side, ...metrics })}\n`)
    }
  }
  console.log(`\n${scenario}, ${values.runs} runs per build`)
  console.table(Object.fromEntries(Object.keys(samples.before[0])
    .filter((name) => typeof samples.before[0][name] === 'number')
    .map((name) => {
      const before = summarize(samples.before, name)
      const after = summarize(samples.after, name)
      return [name, {
        'before median': before.median,
        'before p95': before.p95,
        'after median': after.median,
        'after p95': after.p95,
        change: before.median === 0 ? '' : `${((after.median / before.median - 1) * 100).toFixed(1)} %`,
      }]
    })))
}

function summarize(samples, name) {
  const sorted = samples.map((sample) => sample[name]).sort((left, right) => left - right)
  const middle = sorted.length >> 1
  const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  return { median: Math.round(median), p95: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]) }
}

function run(scenario, appDir, extraArgs = []) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [script, scenario, resolve(appDir), resolve(values.data), ...extraArgs], {
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code === 0) resolveRun(stdout.trim().split('\n').at(-1))
      else reject(new Error(`${scenario} failed for ${appDir} (exit ${code})`))
    })
  })
}

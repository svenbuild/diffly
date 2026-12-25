// Runs several npm scripts at the same time and fails if one of them fails.
// Usage: node scripts/run-parallel.mjs check build test:unit
import { spawn } from 'node:child_process'

const results = await Promise.all(process.argv.slice(2).map(run))
for (const { script, code, seconds } of results) {
  console.log(`${script}: ${code === 0 ? 'passed' : 'FAILED'} after ${seconds}s`)
}
process.exitCode = results.every(({ code }) => code === 0) ? 0 : 1

function run(script) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(`npm run ${script}`, { shell: true, stdio: 'inherit', windowsHide: true })
    child.once('error', reject)
    child.once('exit', (code) => {
      resolve({ script, code, seconds: Math.round((Date.now() - started) / 1000) })
    })
  })
}

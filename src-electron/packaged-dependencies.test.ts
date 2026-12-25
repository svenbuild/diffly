import { readdir, readFile } from 'node:fs/promises'
import { join, matchesGlob, resolve } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

// Dev and E2E runs have all of node_modules, so a missing package only crashes the released app.
it('packages the code of every npm package that the main process imports', async () => {
  const { build } = JSON.parse(await readFile(resolve(import.meta.dirname, '../package.json'), 'utf8'))
  const excluded = (build.files as string[])
    .filter((pattern) => pattern.startsWith('!'))
    .map((pattern) => pattern.slice(1))
  const names = (await readdir(import.meta.dirname, { recursive: true }))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
  const sources = await Promise.all(names.map((name) => readFile(join(import.meta.dirname, name), 'utf8')))
  const packages = new Set(sources.flatMap((source) => {
    // Compiling removes the type-only imports.
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023, verbatimModuleSyntax: true },
    })
    return ts.preProcessFile(outputText, true, true).importedFiles
      .map(({ fileName }) => /^(@[^/]+\/)?[^/]+/.exec(fileName)![0])
  }))

  expect(packages).toContain('electron-updater')
  expect([...packages].filter((name) =>
    excluded.some((pattern) => matchesGlob(`node_modules/${name}/index.js`, pattern)))).toEqual([])
})

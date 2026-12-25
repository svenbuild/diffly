import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

// A misspelled variable without a fallback fails silently: the color is just missing.
it('defines every CSS variable that a style reads without a fallback', async () => {
  const root = resolve(import.meta.dirname, '../src')
  const names = (await readdir(root, { recursive: true }))
    .filter((name) => /\.(css|svelte|ts)$/.test(name) && !name.endsWith('.test.ts'))
  const source = (await Promise.all(names.map((name) => readFile(join(root, name), 'utf8')))).join('\n')
  const read = new Set(Array.from(source.matchAll(/var\((--[\w-]+)\)/g), (match) => match[1]!))
  const defined = new Set(Array.from(source.matchAll(/(--[\w-]+)['"]?\s*[:=]/g), (match) => match[1]!))

  expect([...read].filter((name) => !defined.has(name) && !/^--(diffs|trees)-/.test(name))).toEqual([])
  expect(read.size).toBeGreaterThan(50)
})

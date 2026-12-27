import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { _electron as electron } from 'playwright'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crashApp, electronArgs, expectNoWriteWhileReloading, openCommentForm, reloadAndWait, setHeight } from './app'
import { clickChange, expectFileStart, expectTopLine, holdHighlighting, leaveEditBeforeRefresh, leaveEditWithoutRefresh, lineAtRest, rightNumber, saveLineAbove, scrollInto, topLine } from './top-line'
import { commentedVersions, expectCommentsAtSeenLines } from './comment-line'
import { distanceFromMiddle, expectInMiddle, search, searchResults } from './search'

let app: ElectronApplication
let page: Page
let root: string
let left: string
let right: string
let rendererErrors: string[] = []
let mainErrors = ''
const editorEndShortcut = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'
const editorReplaceShortcut = process.platform === 'darwin' ? 'Meta+Alt+f' : 'Control+Alt+f'

async function launchWorkspace() {
  const appEnvironment = { ...process.env }
  delete appEnvironment.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    args: electronArgs,
    env: {
      ...appEnvironment,
      DIFFLY_E2E_LEFT: left,
      DIFFLY_E2E_RIGHT: right,
      DIFFLY_USER_DATA_DIR: join(root, 'user-data'),
    },
  })
  app.process().stderr?.on('data', (chunk: Buffer) => { mainErrors += chunk })
  page = await app.firstWindow()
  await page.waitForFunction(() => (window as unknown as { __difflyE2E?: unknown }).__difflyE2E)
  await page.waitForFunction(() => {
    const state = (window as unknown as { __difflyE2E: { getState(): { screen: string; loading: boolean; directoryEntries: number } } }).__difflyE2E.getState()
    return state.screen === 'compare' && !state.loading && state.directoryEntries > 0
  })
}

// Compares again without a new app. Routes only see the scripts of the page when they exist before it loads.
async function reloadPage() {
  await page.reload()
  await page.waitForFunction(() => {
    const harness = (window as unknown as { __difflyE2E?: { getState(): { screen: string; loading: boolean; directoryEntries: number } } }).__difflyE2E
    const state = harness?.getState()
    return state?.screen === 'compare' && !state.loading && state.directoryEntries > 0
  })
}

test.beforeEach(async () => {
  rendererErrors = []
  mainErrors = ''
  root = await mkdtemp(join(tmpdir(), 'diffly-e2e-'))
  left = join(root, 'left')
  right = join(root, 'right')
  await import('node:fs/promises').then(({ mkdir }) => Promise.all([
    mkdir(left), mkdir(right),
  ]))
  await writeFile(join(left, 'app.ts'), 'export const message = "old"\n')
  await writeFile(join(right, 'app.ts'), 'export const message = "new"\n')
  await launchWorkspace()
  page.on('pageerror', error => rendererErrors.push(error.stack ?? error.message))
})

test.afterEach(async () => {
  await page?.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app?.close().catch(() => undefined)
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  expect(rendererErrors).toEqual([])
  // Every test starts with a folder compare, which has to run in its worker.
  expect(mainErrors).not.toContain('Folder compare worker failed')
})

test('edits an inactive theme without selecting it and preserves both appearance drafts', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  const selected = page.locator('.t3-theme-circle-button[aria-pressed="true"]')
  const before = await selected.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))
  const edit = page.getByRole('button', { name: 'Edit Absolutely', exact: true })
  await edit.click()
  const panel = page.getByRole('dialog', { name: 'Edit theme', exact: true })
  await expect(panel).toBeVisible()
  expect(await selected.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))).toEqual(before)
  await panel.getByRole('button', { name: 'Dark', exact: true }).click()
  await panel.getByRole('textbox', { name: 'Accent hex value', exact: true }).fill('#123456')
  await panel.getByRole('button', { name: 'Light', exact: true }).click()
  await panel.getByRole('textbox', { name: 'Accent hex value', exact: true }).fill('#abcdef')
  await panel.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(panel.getByRole('textbox', { name: 'Accent hex value', exact: true })).toHaveValue('#123456')
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
  expect(await selected.evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')))).toEqual(before)
  await edit.click()
  await panel.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(panel.getByRole('textbox', { name: 'Accent hex value', exact: true })).toHaveValue('#123456')
  await panel.getByRole('button', { name: 'Light', exact: true }).click()
  await expect(panel.getByRole('textbox', { name: 'Accent hex value', exact: true })).toHaveValue('#abcdef')
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
})

test('creates a named theme without changing the current theme and restores it after reload', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('button', { name: 'Create theme', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Create theme', exact: true })
  await panel.getByPlaceholder('e.g. Aurora').fill('Audit theme')
  await panel.getByRole('button', { name: 'Dark', exact: true }).click()
  await panel.getByRole('textbox', { name: 'Accent hex value', exact: true }).fill('#13579b')
  await panel.getByRole('button', { name: 'Create theme', exact: true }).click()
  const useTheme = page.getByRole('button', { name: 'Use Audit theme for dark mode', exact: true })
  await expect(useTheme).toHaveAttribute('aria-pressed', 'false')
  await useTheme.click()
  await expect(useTheme).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => page.evaluate(() => window.diffly.loadSessionState())).toMatchObject({
    appearance: { customThemes: expect.arrayContaining([expect.objectContaining({ name: 'Audit theme' })]) },
  })
  await page.reload()
  await page.waitForFunction(() => {
    const harness = (window as unknown as { __difflyE2E?: { getState(): { screen: string; loading: boolean; directoryEntries: number } } }).__difflyE2E
    const state = harness?.getState()
    return state?.screen === 'compare' && !state.loading && state.directoryEntries > 0
  })
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('button', { name: 'Edit Audit theme', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Edit theme', exact: true })
  await editor.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect(editor.getByRole('textbox', { name: 'Accent hex value', exact: true })).toHaveValue('#13579b')
})

test('compare settings render every section and keep the active comparison intact', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Compare', exact: true }).click()
  const navigation = page.getByRole('navigation', { name: 'Compare settings sections' })
  for (const section of ['Layout & context', 'Code rendering', 'Syntax & limits', 'Mouse & selection', 'Tree structure', 'Tree density', 'Tree search']) {
    await navigation.getByRole('button', { name: section, exact: true }).click()
    await expect(page.locator('.compare-settings-main .settings-row').first()).toBeVisible()
    await expect(page.locator('.settings-preview-host')).toBeVisible()
  }
  await page.getByRole('button', { name: 'Close settings', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
})

test('shows the first comparison after the settings were open on the start screen', async () => {
  await openFileComparison(async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Close settings', exact: true }).click()
  })
})

test('theme inspector highlights app elements and cleans up on escape', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('button', { name: 'Edit Absolutely', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Edit theme', exact: true })
  await panel.getByRole('button', { name: 'Inspect', exact: true }).click()
  const target = page.locator('.settings-section-link').first()
  await target.hover()
  await expect(page.locator('[data-theme-inspector-highlight]')).toBeVisible()
  await expect(page.locator('[data-theme-inspector-label]')).toHaveText(/Background|Surface|Text|Accent|Border/)
  await page.keyboard.press('Escape')
  await expect(page.locator('html')).not.toHaveClass(/theme-inspecting/)
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
})

test('overlay and input edits change only their corresponding UI surfaces', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('button', { name: 'Edit Diffly', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Edit theme', exact: true })
  await panel.getByRole('switch', { name: 'Advanced', exact: true }).check()
  const surfaces = () => page.evaluate(() => {
    const bg = (selector: string) => getComputedStyle(document.querySelector(selector)!).backgroundColor
    return { overlay: bg('.t3-theme-editor-panel'), input: bg('.t3-editor-form-row input'), surface: bg('.t3-theme-card') }
  })
  const before = await surfaces()
  const heading = panel.locator('.t3-theme-editor-panel-heading strong')
  const previousTextColor = await heading.evaluate(element => getComputedStyle(element).color)
  await panel.getByRole('textbox', { name: 'Text hex value', exact: true }).fill('#d32a8f')
  await expect.poll(() => heading.evaluate(element => getComputedStyle(element).color)).not.toBe(previousTextColor)
  expect(await surfaces()).toEqual(before)
  await panel.getByRole('textbox', { name: 'Overlay hex value', exact: true }).fill('#13579b')
  await expect.poll(async () => (await surfaces()).overlay).not.toBe(before.overlay)
  const overlayChanged = await surfaces()
  expect(overlayChanged.input).toBe(before.input)
  expect(overlayChanged.surface).toBe(before.surface)
  await panel.getByRole('textbox', { name: 'Input hex value', exact: true }).fill('#2468ac')
  await expect.poll(async () => (await surfaces()).input).not.toBe(before.input)
  const inputChanged = await surfaces()
  expect(inputChanged.overlay).toBe(overlayChanged.overlay)
  expect(inputChanged.surface).toBe(before.surface)
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
})

test('resets built-in colors with cancel, live preview, and independent variants', async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.getByRole('button', { name: 'Use dark mode', exact: true }).click()
  const edit = page.getByRole('button', { name: 'Edit Diffly', exact: true })
  await edit.click()
  const panel = page.getByRole('dialog', { name: 'Edit theme', exact: true })
  const accent = panel.getByRole('textbox', { name: 'Accent hex value', exact: true })
  const original = await accent.inputValue()
  await accent.fill('#123456')
  await panel.getByRole('button', { name: 'Light', exact: true }).click()
  await accent.fill('#abcdef')
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
  await edit.click()
  await panel.getByRole('button', { name: 'Reset colors', exact: true }).click()
  await expect(accent).toHaveValue(original)
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim().toLowerCase())).toBe(original.toLowerCase())
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await edit.click()
  await expect(accent).toHaveValue('#123456')
  await panel.getByRole('button', { name: 'Reset colors', exact: true }).click()
  await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
  await edit.click()
  await expect(accent).toHaveValue(original)
  await panel.getByRole('button', { name: 'Light', exact: true }).click()
  await expect(accent).toHaveValue('#abcdef')
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect.poll(() => page.evaluate(async () => (await window.diffly.loadSessionState())?.appearance?.darkOverrides)).toEqual({})
})

for (const variant of ['light', 'dark'] as const) {
  test(`previews, saves, and restores all twelve ${variant} theme colors`, async () => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: 'Appearance', exact: true }).click()
    await page.getByRole('button', { name: `Use ${variant} mode`, exact: true }).click()
    const originalAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent'))
    await page.getByRole('button', { name: 'Edit Diffly', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Edit theme', exact: true })
    await panel.getByRole('switch', { name: 'Advanced', exact: true }).check()
    const fields = [
      ['Background', '--canvas', '#122334'], ['Surface', '--surface', '#233445'],
      ['Raised surface', '--surface-alt', '#344556'], ['Overlay', '--overlay-surface', '#455667'],
      ['Text', '--text', '#a1b2c3'], ['Muted text', '--muted', '#b2c3d4'],
      ['Border', '--border', '#566778'], ['Input', '--input-surface', '#677889'],
      ['Accent', '--accent', '#789abc'], ['Added changes', '--success', '#89abcd'],
      ['Removed changes', '--danger', '#9abcde'], ['Syntax accent', '--skill', '#abcdef'],
    ]
    for (const [label, variable, color] of fields) {
      await panel.getByRole('textbox', { name: `${label} hex value`, exact: true }).fill(color)
      await expect.poll(() => page.evaluate(variable => getComputedStyle(document.documentElement).getPropertyValue(variable).trim().toLowerCase(), variable)).toBe(color)
    }
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent'))).toBe(originalAccent)
    await page.getByRole('button', { name: 'Edit Diffly', exact: true }).click()
    await panel.getByRole('switch', { name: 'Advanced', exact: true }).check()
    for (const [label, , color] of fields) {
      await panel.getByRole('textbox', { name: `${label} hex value`, exact: true }).fill(color)
    }
    await panel.getByRole('button', { name: 'Save changes', exact: true }).click()
    await page.getByRole('button', { name: 'Edit Diffly', exact: true }).click()
    await panel.getByRole('switch', { name: 'Advanced', exact: true }).check()
    for (const [label, variable, color] of fields) {
      await expect(panel.getByRole('textbox', { name: `${label} hex value`, exact: true })).toHaveValue(new RegExp(`^${color}$`, 'i'))
      await expect.poll(() => page.evaluate(variable => getComputedStyle(document.documentElement).getPropertyValue(variable).trim().toLowerCase(), variable)).toBe(color)
    }
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.getByRole('button', { name: 'Close settings', exact: true }).click()
    await expect.poll(() => page.evaluate(() => {
      function findKeyword(root: Document | ShadowRoot): string | null {
        for (const element of root.querySelectorAll('*')) {
          if (element.shadowRoot) {
            const found = findKeyword(element.shadowRoot)
            if (found) return found
          }
          if (element.tagName === 'SPAN' && element.textContent?.trim() === 'export') return getComputedStyle(element).color
        }
        return null
      }
      return findKeyword(document)
    })).toBe('rgb(171, 205, 239)')
  })
}

test('edits, undoes, redoes, and saves through the shared document workspace', async () => {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing/ })
  await expect(editor).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Diff', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(editor.getByText('"old"', { exact: true })).toBeVisible()
  await expect(editor.getByText('"new"', { exact: true })).toBeVisible()
  const editable = editor.locator('[contenteditable="true"]').first()
  await editable.click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// e2e')
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('button', { name: 'Redo', exact: true }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('// e2e')
  await page.waitForFunction(() => {
    const state = (window as unknown as { __difflyE2E: { getState(): { activeDocumentDirty: boolean; activeDocumentSaving: boolean } } }).__difflyE2E.getState()
    return !state.activeDocumentDirty && !state.activeDocumentSaving
  })
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()

  await editable.click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('\n// diff edit')
  await editor.getByRole('button', { name: 'Diff', exact: true }).click()
  await expect(editor.locator('[contenteditable="true"]').first()).toBeVisible()
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('// diff edit')
})

test('compares many files and edits the end of a large file', { tag: '@gpu' }, async () => {
  const lines = Array.from({ length: 3000 }, (_, index) => `const value${index} = ${index}`)
  await writeFile(join(left, 'app.ts'), `${lines.join('\n')}\n`)
  const rightText = `${lines.join('\n').replace('= 1500', '= 0')}\n`
  await writeFile(join(right, 'app.ts'), rightText)
  await Promise.all(Array.from({ length: 300 }, async (_, index) => {
    await writeFile(join(left, `file-${index}.txt`), 'same\n')
    await writeFile(join(right, `file-${index}.txt`), index % 3 === 0 ? 'changed\n' : 'same\n')
  }))
  await reloadPage()
  const entries = () => page.evaluate(() =>
    (window as unknown as { __difflyE2E: { getState(): { directoryEntries: number } } }).__difflyE2E.getState().directoryEntries)
  expect(await entries()).toBe(101)

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  // The editor sets a caret when it opens and shows it once it has the focus.
  const caret = page.locator('.workspace-editor-host [data-caret]')
  await expect(caret).toBeVisible()
  await page.keyboard.press(editorEndShortcut)
  await expect(page.locator('.workspace-editor-host').getByText('const value2999 = 2999').first()).toBeVisible()
  // The rows can be there before the caret has moved.
  await expect(caret).toBeInViewport()
  await page.keyboard.type('// the end')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(async () => (await readFile(join(right, 'app.ts'), 'utf8')).trimEnd())
    .toBe(`${rightText.trimEnd()}// the end`)
})

test('shows and edits the last line of a large file whatever its length', async () => {
  // The library draws rows in blocks of 50: length and height decide whether the last block is there.
  await setHeight(page, 1050)
  for (const length of [1010, 1060]) {
    const lines = Array.from({ length }, (_, index) => `const value${index} = ${index}`)
    await writeFile(join(left, 'app.ts'), lines.join('\n'))
    await writeFile(join(right, 'app.ts'), lines.join('\n').replace('= 500', '= 0'))
    await reloadPage()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const caret = page.locator('.workspace-editor-host [data-caret]')
    await expect(caret).toBeVisible()
    await page.keyboard.press(editorEndShortcut)
    await expect(caret).toBeInViewport()
    const last = page.locator(`.workspace-editor-host [contenteditable="true"] [data-line="${length}"]`)
    await expect(last).toBeInViewport()
    await page.keyboard.type('// end')
    await expect(last).toHaveText(`${lines.at(-1)}// end`)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('// end')
  }
})

test('draws only the rows near the view while a file of 900 lines is edited', async () => {
  const lines = Array.from({ length: 900 }, (_, index) => `const value${index} = ${index}`)
  await writeFile(join(left, 'app.ts'), lines.join('\n'))
  const text = lines.join('\n').replace('= 500', '= 0')
  await writeFile(join(right, 'app.ts'), text)
  await reloadPage()
  await setHeight(page, 900)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const host = page.locator('.workspace-editor-host')
  const caret = host.locator('[data-caret]')
  const row = (line: number) => host.locator(`[contenteditable="true"] [data-line="${line}"]`)
  await expect(caret).toBeVisible()
  await expect(row(1)).toHaveText(lines[0]!)
  await expect(row(900)).toHaveCount(0)

  // Down to fewer lines than the limit, and back.
  await host.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(row(900)).toBeInViewport()
  await expect(row(1)).toHaveCount(0)
  await row(900).click()
  await page.keyboard.press(editorEndShortcut)
  await expect(caret).toBeInViewport()
  await page.keyboard.type('// end')
  await expect(row(900)).toHaveText(`${lines[899]}// end`)
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowUp' : 'Control+Shift+Home')
  await expect(row(1)).toBeInViewport()
  await page.keyboard.insertText('short')
  await expect(host.locator('[contenteditable="true"] [data-line]:not([data-line-type="change-deletion"])')).toHaveText(['short'])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toBe(`${text}// end`)
})

for (const [name, late] of [
  ['keeps the caret of a jump in a large file when the browser reports its old one late', true],
  ['follows the caret of the browser after a jump in a large file', false],
] as const) {
  test(name, async () => {
    const lines = Array.from({ length: 3000 }, (_, index) => `const value${index} = ${index}`)
    await writeFile(join(left, 'app.ts'), lines.join('\n'))
    await writeFile(join(right, 'app.ts'), lines.join('\n').replace('= 1500', '= 0'))
    await reloadPage()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const host = page.locator('.workspace-editor-host')
    const caret = host.locator('[data-caret]')
    await expect(caret).toBeVisible()
    // The editor ignores the browser for two frames after it takes the focus or renders.
    const passFrames = () => page.evaluate(async () => {
      for (let frame = 0; frame < 5; frame += 1) await new Promise(requestAnimationFrame)
    })
    await passFrames()
    if (late) {
      // On a slow machine the event for the first line comes only after the jump.
      await page.evaluate(() => window.addEventListener('keydown', ({ key }) => {
        if (key === 'End' || key === 'ArrowDown') document.dispatchEvent(new Event('selectionchange'))
      }))
    }
    await page.keyboard.press(editorEndShortcut)
    await expect(host.getByText('const value2999 = 2999').first()).toBeVisible()
    if (!late) {
      await expect(caret).toBeInViewport()
      await host.evaluate((element) => { element.scrollTop = 0 })
      await expect(caret).toHaveCount(0)
      await passFrames()
      await host.evaluate((element) => {
        const root = element.querySelector('diffs-container')!.shadowRoot as ShadowRoot & { getSelection(): Selection }
        const row = root.querySelector('[contenteditable="true"] [data-line="3"]')!
        root.getSelection().collapse(document.createTreeWalker(row, NodeFilter.SHOW_TEXT).nextNode(), 0)
      })
    }
    await expect(caret).toBeInViewport()
    await page.keyboard.type('/*x*/')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(async () => (await readFile(join(right, 'app.ts'), 'utf8')).split('\n').findIndex(line => line.includes('/*x*/')))
      .toBe(late ? 2999 : 2)
  })
}

test('keeps the selection of the editor in a large file when the browser reports an older one', async () => {
  const lines = Array.from({ length: 3000 }, (_, index) => `const value${index} = ${index}`)
  await writeFile(join(left, 'app.ts'), `${lines.join('\n')}\n`)
  const text = `${lines.join('\n').replace('= 1500', '= 0')}\n`
  await writeFile(join(right, 'app.ts'), text)
  await reloadPage()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor-host [data-caret]')).toBeVisible()
  const passFrames = () => page.evaluate(async () => {
    for (let frame = 0; frame < 5; frame += 1) await new Promise(requestAnimationFrame)
  })
  await passFrames()
  // The browser only knows the drawn rows. When the next key is quick, its event comes after that key.
  await page.evaluate(() => window.addEventListener('keydown', ({ key }) => {
    if (key === 'c' || key === 'x') document.dispatchEvent(new Event('selectionchange'))
  }))
  const clipboard = () => app.evaluate(({ clipboard }) => clipboard.readText())
  await app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await page.keyboard.press('ControlOrMeta+a')
  await passFrames()
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(clipboard).toBe(text)
  await app.evaluate(({ clipboard }) => clipboard.writeText(''))
  await page.keyboard.press('ControlOrMeta+x')
  await expect.poll(clipboard).toBe(text)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toBe('')

  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+a')
  await passFrames()
  await page.locator('.workspace-editor-host').evaluate((host) => { host.scrollTop = 0 })
  const row = page.locator('.workspace-editor-host [contenteditable="true"] [data-line="3"]')
  await row.click({ position: { x: 1, y: 8 } })
  await expect(page.locator('.workspace-editor-host [data-caret]')).toBeInViewport()
  await page.keyboard.type('Q')
  await expect(row).toHaveText('Qconst value2 = 2')
  // A row that is drawn again with an older text moves the caret of the browser to its start.
  await passFrames()
  await row.evaluate((element) => {
    const root = element.getRootNode() as ShadowRoot & { getSelection(): Selection }
    root.getSelection().collapse(element, 0)
  })
  await passFrames()
  await page.keyboard.type('R')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toBe(text.replace('const value2 ', 'QRconst value2 '))
})

test('selects lines of a large file that are far apart', async () => {
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  const lines = Array.from({ length: 4000 }, (_, index) => `const value${index + 1} = ${index}`)
  await writeFile(join(left, 'app.ts'), `${lines.join('\n')}\n`)
  await writeFile(join(right, 'app.ts'), `${lines.join('\n').replace('= 1500', '= 0')}\n`)
  const pane = (folder: string) => ({
    currentPath: folder, history: [folder], historyIndex: 0,
    selectedTargetPath: join(folder, 'app.ts'), selectedTargetKind: 'file',
  })
  await writeFile(join(root, 'user-data', 'session.json'), JSON.stringify({
    mode: 'file', setupMode: 'local', ignoreWhitespace: false, ignoreCase: false, checkForUpdatesOnLaunch: false,
    viewerSettings: { expandUnchanged: true }, leftPane: pane(left), rightPane: pane(right),
  }))
  const appEnvironment: Record<string, string | undefined> = { ...process.env, DIFFLY_USER_DATA_DIR: join(root, 'user-data') }
  delete appEnvironment.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: electronArgs, env: appEnvironment as Record<string, string> })
  page = await app.firstWindow()
  page.on('pageerror', error => rendererErrors.push(error.stack ?? error.message))
  await page.locator('.setup-compare-button').click()

  const row = (host: string, line: number) => page.locator(`${host} [data-additions] [data-content] [data-line="${line}"]`)
  const scrollTo = (host: string, line: number) => expect(async () => {
    await page.locator(host).evaluate((element, target) => { element.scrollTop = target * 16 - 300 }, line)
    await expect(row(host, line)).toBeInViewport({ timeout: 1000 })
  }).toPass()
  const selectedLines = () => page.evaluate(() => {
    const shadow = document.querySelector('.pierre-diff-host diffs-container')!.shadowRoot as ShadowRoot & { getSelection(): Selection }
    const selected = shadow.getSelection().toString().split('\n')
    return [selected.length, selected[0], selected.at(-1)]
  })
  const start = { position: { x: 1, y: 8 } }

  const view = '.pierre-diff-host'
  // The syntax colors arrive later and replace the rows, which moves the caret of the browser to line 1.
  await expect(row(view, 41).locator('span[style]').first()).toBeVisible()
  await row(view, 41).click(start)
  await scrollTo(view, 3500)
  await row(view, 3500).click({ position: { x: 400, y: 8 }, modifiers: ['Shift'] })
  expect(await selectedLines()).toEqual([3460, lines[40], lines[3499]])

  // Both ends of the selection survive scrolling past the middle of the file and back.
  for (const line of [3900, 41]) {
    await scrollTo(view, line)
    expect(await selectedLines()).toEqual([3460, lines[40], lines[3499]])
  }

  const editor = '.workspace-editor-host'
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  // The editor sets its caret and takes the focus once it is ready.
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('DIFFS-CONTAINER')
  await scrollTo(editor, 3500)
  await row(editor, 3500).click(start)
  await expect(page.locator(`${editor} [data-caret]`)).toBeInViewport()
  await scrollTo(editor, 41)
  await row(editor, 41).click({ ...start, modifiers: ['Shift'] })
  await page.keyboard.press('Delete')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8'))
    .toBe(`${[...lines.slice(0, 40), ...lines.slice(3499)].join('\n')}\n`)

  // The lines come back with their text, also where the shorter file ended.
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await scrollTo(editor, 542)
  await expect(row(editor, 542)).toHaveText(lines[541]!)
})

test('keeps comparison tools optional and supports reset plus native editor shortcuts', async () => {
  await expect(page.getByRole('complementary', { name: 'Review workspace' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing/ })
  const editable = editor.locator('[contenteditable="true"]').first()
  await editable.click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// draft')
  await editor.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  await editor.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  await editable.click()
  await page.keyboard.press(editorReplaceShortcut)
  await expect(page.getByRole('complementary', { name: 'Search entire comparison' })).toHaveCount(0)
  await expect(editor.getByPlaceholder('Search', { exact: true })).toBeVisible()
  await expect(editor.getByPlaceholder('Replace', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await editable.click()
  await page.keyboard.press('Control+s')
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('// draft')
  await page.getByRole('button', { name: 'Switch to unified view', exact: true }).click()
  await expect(editor.locator('[contenteditable="true"]').first()).toBeVisible()
})

test('searches as you type without requiring an extra Find click', async () => {
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await panel.getByPlaceholder('Search comparison').fill('message')
  await expect(panel.locator('.workspace-search-results button').first()).toContainText('app.ts')
  await panel.getByRole('button', { name: 'Find', exact: true }).click()
  await expect(panel.getByText(/[1-9]\d* results/)).toBeVisible()
  await expect(panel.locator('.workspace-search-results button').first()).toContainText('app.ts')
})

test('edits a file as plain text when its language cannot be loaded', async () => {
  await writeFile(join(left, 'second.py'), 'before = 1\n')
  await writeFile(join(right, 'second.py'), 'after = 1\n')
  let blocked = 0
  await page.route(/\/python-[^/]*\.js$/, (route) => {
    blocked += 1
    return route.abort()
  })
  await reloadPage()
  await page.getByRole('treeitem', { name: /second.py/ }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing.*second.py/ })
  await editor.locator('[contenteditable="true"]').first().click()
  expect(blocked).toBeGreaterThan(0)
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('# plain')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'second.py'), 'utf8')).toContain('# plain')
})

for (const outcome of ['never answers', 'fails late', 'arrives late'] as const) {
  test(`edits a file as plain text when its language ${outcome}`, async () => {
    await writeFile(join(left, 'second.py'), 'before = 1\n')
    await writeFile(join(right, 'second.py'), 'after = 1\n')
    let answer = () => {}
    const answered = new Promise<void>((resolve) => { answer = resolve })
    await page.route(/\/python-[^/]*\.js$/, async (route) => {
      await answered
      await (outcome === 'fails late' ? route.abort() : route.continue())
    })
    await reloadPage()
    await page.getByRole('treeitem', { name: /second.py/ }).click()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.getByRole('region', { name: /Editing.*second.py/ })
    const editable = editor.locator('[contenteditable="true"]').first()
    const undo = editor.getByRole('button', { name: 'Undo', exact: true })
    // The language is held back until the editor has given up waiting for it.
    await expect(editable).toBeVisible({ timeout: 20_000 })
    await editable.click()
    await page.keyboard.press(editorEndShortcut)
    await page.keyboard.type('# first')
    await expect(editor.getByText('# first')).toBeVisible()

    if (outcome !== 'never answers') {
      const settled = page.waitForEvent(outcome === 'fails late' ? 'requestfailed' : 'requestfinished',
        (request) => /\/python-[^/]*\.js$/.test(request.url()))
      answer()
      await settled
    }
    await page.keyboard.type(' second')
    await expect(editor.getByText('# first second')).toBeVisible()

    // Both views render the file again, which must not change its language: that would drop the history.
    await editor.getByRole('button', { name: 'File', exact: true }).click()
    await expect(editor.getByText('before = 1')).toHaveCount(0)
    await expect(editor.getByText('# first second')).toBeVisible()
    await editor.getByRole('button', { name: 'Diff', exact: true }).click()
    await expect(editor.getByText('before = 1')).toBeVisible()
    await undo.click()
    await expect(editor.getByText('# first second')).toHaveCount(0)
    await editor.getByRole('button', { name: 'Redo', exact: true }).click()
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => readFile(join(right, 'second.py'), 'utf8')).toContain('# first second')

    if (outcome === 'arrives late') {
      const colored = editor.locator('[style*="--diffs-token-light"]')
      await expect(colored).toHaveCount(0)
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(editor).toHaveCount(0)
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(colored.getByText('before').first()).toBeVisible()
    }
  })
}

/** Opens a long file for editing whose colors wait for `release`, which ends in an answer or an error of the worker. */
async function editLongFile(lines: string[], outcome: 'arrive' | 'fail' = 'arrive') {
  const text = `${lines.join('\n')}\n`
  await writeFile(join(left, 'long.ts'), text)
  await writeFile(join(right, 'long.ts'), text.replace(lines[500]!, '// changed'))
  await reloadPage()
  await page.getByRole('treeitem', { name: /long.ts/ }).click()
  await expect(page.locator('.directory-code-view-host [data-line]').first()).toBeVisible()
  // Only the worker of the editor starts after this.
  await page.evaluate((outcome) => {
    const answers: (() => void)[] = []
    const Original = window.Worker
    Object.assign(window, { heldColors: answers })
    window.Worker = class extends Original {
      override addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        super.addEventListener(type, (event) => {
          const answer = () => (listener as EventListener)(event)
          if (type !== 'message' || (event as MessageEvent<{ requestType: string }>).data.requestType !== 'diff') answer()
          else if (outcome === 'arrive') answers.push(answer)
          else answers.push(() => { this.dispatchEvent(new ErrorEvent('error', { message: 'broken on purpose' })) })
        })
      }
    }
  }, outcome)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing.*long.ts/ })
  const row = (side: 'deletions' | 'additions', line: number) =>
    editor.locator(`[data-${side}] [data-content] [data-line="${line}"]`)
  const colors = (side: 'deletions' | 'additions', line: number) => row(side, line).locator('[style]').evaluateAll(
    (spans) => new Set(spans.map((span) => (span as HTMLElement).style.cssText)).size)
  // The editor has set its caret in the first line.
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('DIFFS-CONTAINER')
  await expect(row('deletions', 1)).toHaveText(lines[0]!)
  await page.waitForFunction(() => (window as unknown as { heldColors: unknown[] }).heldColors.length > 0)
  expect(await colors('deletions', 1)).toBe(0)
  return {
    editor, row, colors, text: text.replace(lines[500]!, '// changed'),
    release: () => page.evaluate(() => (window as unknown as { heldColors: (() => void)[] }).heldColors.splice(0).forEach(answer => answer())),
    /** Where the character of a line in the edited file is on the screen. */
    point: (line: number, character: number) => row('additions', line).evaluate((element, character) => {
      const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
      let rest = character
      while (texts.nextNode() && rest >= texts.currentNode.textContent!.length) rest -= texts.currentNode.textContent!.length
      const range = document.createRange()
      range.setStart(texts.currentNode, rest)
      range.setEnd(texts.currentNode, rest + 1)
      const box = range.getBoundingClientRect()
      return { x: box.left + 1, y: box.top + box.height / 2 }
    }, character),
  }
}

const longFile = (length: number) => Array.from({ length }, (_, index) => `const value${index + 1} = "${index}" + other(${index}) // note`)

test('edits a long file as plain text until its colors arrive', async () => {
  const lines = longFile(1500)
  const { editor, row, colors, release, text } = await editLongFile(lines)
  await page.keyboard.type('// typed')
  await page.keyboard.press('Enter')
  await page.keyboard.type('const early = 1;')
  await expect(row('additions', 2)).toHaveText(`const early = 1;${lines[0]}`)

  await release()
  await expect.poll(() => colors('deletions', 1)).toBeGreaterThan(1)
  expect(await colors('additions', 4)).toBeGreaterThan(1)
  await page.keyboard.type(' late()')
  await expect(row('additions', 2)).toHaveText(`const early = 1; late()${lines[0]}`)
  await expect(row('additions', 3)).toHaveText(lines[1]!)
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'long.ts'), 'utf8')).toBe(`// typed\nconst early = 1; late()${text}`)
})

test('keeps a long file as plain text when its colors fail, and colors the next one', async () => {
  const lines = longFile(1500)
  await writeFile(join(left, 'next.ts'), `${lines.join('\n')}\n// left\n`)
  await writeFile(join(right, 'next.ts'), `${lines.join('\n')}\n`)
  const { row, colors, release } = await editLongFile(lines, 'fail')
  const failed = page.waitForEvent('console', (message) => message.type() === 'error')
  await release()
  await failed
  await page.keyboard.type('const typed = 1;')
  await expect(row('additions', 1)).toHaveText(`const typed = 1;${lines[0]}`)
  expect(await colors('deletions', 1)).toBe(0)

  await page.getByRole('treeitem', { name: /next.ts/ }).click()
  const next = page.getByRole('region', { name: /Editing.*next.ts/ })
  await expect(next.locator('[data-deletions] [data-line="1"] [style]').first()).toBeVisible()
})

test('gives the next file its colors from a worker after one took too long', async () => {
  const lines = longFile(1500)
  await writeFile(join(left, 'next.ts'), `${lines.join('\n')}\n// left\n`)
  await writeFile(join(right, 'next.ts'), `${lines.join('\n')}\n`)
  // Long waits end when the test says so: a slow machine needs seconds for the colors alone.
  await page.addInitScript(() => {
    const wait = window.setTimeout.bind(window)
    const longWaits: (() => void)[] = []
    Object.assign(window, { longWaits })
    window.setTimeout = ((run: () => void, ms = 0) => {
      if (ms >= 30_000) longWaits.push(run)
      return wait(run, ms)
    }) as typeof window.setTimeout
  })
  const gaveUp = page.waitForEvent('console', (message) => /does not answer/.test(message.text()))
  const { colors, release } = await editLongFile(lines)
  await page.evaluate(() => (window as unknown as { longWaits: (() => void)[] }).longWaits.splice(0).forEach(run => run()))
  await gaveUp
  expect(await colors('deletions', 1)).toBe(0)
  await page.evaluate(() => { (window as unknown as { heldColors: unknown[] }).heldColors.length = 0 })

  await page.getByRole('treeitem', { name: /next.ts/ }).click()
  await expect(page.getByRole('region', { name: /Editing.*next.ts/ })).toBeVisible()
  await page.waitForFunction(() => (window as unknown as { heldColors: unknown[] }).heldColors.length > 0)
  await release()
  await expect(page.getByRole('region', { name: /Editing.*next.ts/ }).locator('[data-deletions] [data-line="1"] [style]').first()).toBeVisible()
})

test('shows the caret after a paste into a large file and keeps the colors below it', async () => {
  const lines = longFile(1120)
  await writeFile(join(left, 'app.ts'), `${lines.join('\n')}\n`)
  await writeFile(join(right, 'app.ts'), `${lines.join('\n').replace(lines[500]!, '// changed')}\n`)
  await setHeight(page, 1050)
  await reloadPage()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const host = page.locator('.workspace-editor-host')
  const row = (line: number) => host.locator(`[contenteditable="true"] [data-line="${line}"]`)
  await expect(row(1).locator('[style]').first()).toBeVisible()
  await row(41).click({ position: { x: 1, y: 8 } })
  await expect(host.locator('[data-caret]')).toBeInViewport()
  await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), longFile(130).join('\n') + '\n')
  await page.keyboard.press('ControlOrMeta+v')
  await expect(host.locator('[data-caret]')).toBeInViewport()
  await expect(row(171)).toHaveText(lines[40]!)
  await expect.poll(() => host.locator('[contenteditable="true"] [data-line]').evaluateAll((rows) =>
    rows.filter((element) => !element.querySelector('[style]')).map((element) => (element as HTMLElement).dataset.line))).toEqual([])
})

test('keeps the focus after typing in the empty last line of a large file and scrolling up', async () => {
  const text = `${longFile(1100).join('\n')}\n`
  await writeFile(join(left, 'app.ts'), text)
  await writeFile(join(right, 'app.ts'), text.replace('"500"', '"changed"'))
  await reloadPage()
  await setHeight(page, 1050)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const host = page.locator('.workspace-editor-host')
  const row = (line: number) => host.locator(`[contenteditable="true"] [data-line="${line}"]`)
  await expect(host.locator('[data-caret]')).toBeVisible()
  await page.keyboard.press(editorEndShortcut)
  await expect(row(1100)).toBeInViewport()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('F')
  await expect(row(1101)).toHaveText('F')
  // The last rows go away one step after the other.
  for (let step = 0; step < 8; step += 1) {
    await host.evaluate(async (element) => {
      element.scrollTop -= 300
      for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame)
    })
  }
  await expect(row(1101)).toHaveCount(0)
  await page.keyboard.type('G')
  await expect(row(1101)).toHaveText('FG')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toBe(`${text.replace('"500"', '"changed"')}FG`)
})

test('leaves a mouse selection alone while the button is pressed and the colors arrive', async () => {
  const lines = longFile(3500)
  const { editor, row, colors, release, point, text } = await editLongFile(lines)
  const from = await point(5, 15)
  const to = await point(5, 29)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x - 20, to.y, { steps: 3 })
  await release()
  await page.waitForTimeout(500)
  expect(await colors('deletions', 1)).toBe(0)
  await page.mouse.move(to.x, to.y, { steps: 3 })
  await page.mouse.up()
  await expect.poll(() => colors('deletions', 1)).toBeGreaterThan(1)
  await page.keyboard.type('XY')
  await expect(row('additions', 5)).toHaveText('const value5 = XY // note')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'long.ts'), 'utf8')).toBe(text.replace('"4" + other(4)', 'XY'))
})

for (const [input, length] of [['mouse', 600], ['pen', 3500], ['key', 600]] as const) {
  test(`follows a ${input} press right behind the arriving colors in ${length} lines`, async () => {
    const lines = longFile(length)
    const { editor, row, colors, release, point, text } = await editLongFile(lines)
    const devTools = await page.context().newCDPSession(page)
    const edit = page.getByRole('button', { name: 'Edit', exact: true })
    const expected = text.split('\n')
    for (const line of [12, 4, 9]) {
      const caret = await point(line - 1, 5)
      await page.mouse.click(caret.x, caret.y)
      const { x, y } = await point(line, 5)
      await page.mouse.move(x, y)
      // Blocks the window right behind the new rows, so that the press waits for them.
      await page.evaluate(() => {
        const root = document.querySelector('.workspace-editor-host diffs-container')!.shadowRoot!
        const observer = new MutationObserver(() => {
          if (!root.querySelector('[data-deletions] [data-line] [style]')) return
          observer.disconnect()
          console.info('colored')
          const end = performance.now() + 300
          while (performance.now() < end);
        })
        observer.observe(root, { childList: true, subtree: true })
      })
      const colored = page.waitForEvent('console', (message) => message.text() === 'colored')
      await release()
      await colored
      if (input === 'key') await page.keyboard.press('ArrowDown')
      else {
        const press = { x, y, button: 'left', clickCount: 1, pointerType: input } as const
        await devTools.send('Input.dispatchMouseEvent', { ...press, type: 'mousePressed', buttons: 1 })
        // Nobody releases the button in the same moment.
        await page.waitForTimeout(80)
        await devTools.send('Input.dispatchMouseEvent', { ...press, type: 'mouseReleased', buttons: 0 })
      }
      expect(await colors('deletions', 1)).toBeGreaterThan(1)
      await page.waitForTimeout(100)
      await page.keyboard.type('Q')
      expected[line - 1] = `${lines[line - 1]!.slice(0, 5)}Q${lines[line - 1]!.slice(5)}`
      await expect(row('additions', line)).toHaveText(expected[line - 1]!)
      if (line === 9) continue
      // The next round starts as plain text again.
      await edit.click()
      await expect(editor).toHaveCount(0)
      await edit.click()
      await page.waitForFunction(() => (window as unknown as { heldColors: unknown[] }).heldColors.length > 0)
      await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('DIFFS-CONTAINER')
    }
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => readFile(join(right, 'long.ts'), 'utf8')).toBe(expected.join('\n'))
  })
}

test('types at a caret that has scrolled away when the colors arrive', async () => {
  const lines = longFile(3500)
  const { editor, row, colors, release, point, text } = await editLongFile(lines)
  const caret = await point(5, 5)
  await page.mouse.click(caret.x, caret.y)
  await expect(editor.locator('[data-caret]')).toBeInViewport()
  await editor.locator('.workspace-editor-host').evaluate((host) => { host.scrollTop = 9000 })
  await expect(row('additions', 5)).toHaveCount(0)
  await release()
  await expect.poll(() => editor.locator('[data-deletions] [data-line] [style]').count()).toBeGreaterThan(0)
  await page.keyboard.type('Q')
  await expect(row('additions', 5)).toHaveText(`constQ${lines[4]!.slice(5)}`)
  expect(await colors('additions', 5)).toBeGreaterThan(1)
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'long.ts'), 'utf8')).toBe(text.replace('const value5 ', 'constQ value5 '))
})

test('leaves the focus outside of the editor alone when the colors arrive', async () => {
  const { editor, row, colors, release } = await editLongFile(longFile(1500))
  await page.keyboard.type('// typed ')
  const text = await row('additions', 1).textContent()
  const save = editor.getByRole('button', { name: 'Save', exact: true })
  await save.focus()
  await release()
  await expect.poll(() => colors('deletions', 1)).toBeGreaterThan(1)
  // The editor takes the focus a frame later.
  await page.waitForTimeout(300)
  await expect(save).toBeFocused()
  await page.keyboard.type('x')
  await expect(row('additions', 1)).toHaveText(text!)
})

test('keeps text typed while the next file loads in the file that is still shown', async () => {
  await writeFile(join(left, 'second.py'), 'before = 1\n')
  await writeFile(join(right, 'second.py'), 'after = 1\n')
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route(/\/python-[^/]*\.js$/, async (route) => {
    await released
    await route.continue()
  })
  await reloadPage()
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  let editor = page.getByRole('region', { name: /Editing.*app.ts/ })
  // Wait until the first file is ready, so that only the second one is still loading.
  await expect(editor.locator('.workspace-editor-host')).toHaveAttribute('aria-busy', 'false')
  await editor.locator('[contenteditable="true"]').first().click()
  await page.keyboard.press(editorEndShortcut)
  await page.getByRole('treeitem', { name: /second.py/ }).click()
  editor = page.getByRole('region', { name: /Editing.*second.py/ })
  await expect(editor.locator('.workspace-editor-host')).toHaveAttribute('aria-busy', 'true')
  await editor.locator('[contenteditable="true"]').first().focus()
  // Text that arrives before the caret is there gets lost.
  await expect(editor.locator('[data-caret]')).toBeVisible()
  // In one step: the editor waits only a few seconds for the language.
  await page.keyboard.insertText('// typed late')
  await expect(editor.getByText('// typed late')).toBeVisible()
  release()
  await expect(editor.getByText('before', { exact: true })).toBeVisible()
  await expect(editor.getByText('// typed late')).toHaveCount(0)
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  editor = page.getByRole('region', { name: /Editing.*app.ts/ })
  await expect(editor.getByText('// typed late')).toBeVisible()
})

test('puts a slow paste only into the file where it started', async () => {
  await writeFile(join(left, 'second.ts'), 'export const second = "before"\n')
  await writeFile(join(right, 'second.ts'), 'export const second = "after"\n')
  await page.getByRole('button', { name: 'Reload compare', exact: true }).click()
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await holdRequests('diffly:clipboard:readText')
  await app.evaluate(({ clipboard }) => clipboard.writeText('// pasted'))

  const open = async (name: string, leftText: string) => {
    await page.getByRole('treeitem', { name }).click()
    const editor = page.getByRole('region', { name: `Editing ${name}` })
    await expect(editor.getByText(leftText, { exact: true })).toBeVisible()
    await expect(editor.locator('.workspace-editor-host')).toHaveAttribute('aria-busy', 'false')
    return editor
  }
  const startPaste = async () => {
    const editor = await open('app.ts', '"old"')
    await editor.locator('[contenteditable="true"]').first().click()
    await page.keyboard.press(editorEndShortcut)
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(waitingRequests).toBe(1)
  }
  const endPaste = async (editor: Locator) => {
    await releaseRequests()
    await page.waitForTimeout(300)
    await expect(editor.getByText('// pasted')).toHaveCount(0)
    await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
  }

  await startPaste()
  await endPaste(await open('second.ts', '"before"'))
  // Back in the first file it could replace a new selection.
  await startPaste()
  await open('second.ts', '"before"')
  await endPaste(await open('app.ts', '"old"'))
})

test('keeps the editor usable after a quick switch to another file and back', async () => {
  await writeFile(join(left, 'second.ts'), 'export const second = "before"\n')
  await writeFile(join(right, 'second.ts'), 'export const second = "after"\n')
  await page.getByRole('button', { name: 'Reload compare', exact: true }).click()
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing.*app.ts/ })
  await editor.locator('[contenteditable="true"]').first().click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// first')
  const save = editor.getByRole('button', { name: 'Save', exact: true })
  await expect(save).toBeEnabled()

  await holdDiffLoads()
  await page.getByRole('treeitem', { name: /second.ts/ }).click()
  await expect(page.getByRole('region', { name: /Editing.*second.ts/ })).toBeVisible()
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  await expect(editor).toBeVisible()
  await expect.poll(async () => {
    await releaseDiffLoads()
    return save.isEnabled()
  }).toBe(true)
  await expect(editor.getByText('// first')).toBeVisible()
  await editor.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(editor.getByText('// first')).toHaveCount(0)
  await expect(save).toBeDisabled()
})

for (const [failure, message] of [['cannot be read', 'This diff could not be read.'], ['fails to load', 'disk error']] as const) {
  test(`shows a file whose diff ${failure} and ends the loading state`, async () => {
    await app.evaluate(({ ipcMain }, failure) => {
      type Handler = (event: unknown, payload: unknown) => unknown
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
      for (const channel of ['diffly:openDiffEntry', 'diffly:openCompareItem']) {
        const handler = handlers.get(channel)!
        handlers.set(channel, async (event, payload) => {
          if (failure === 'fails to load') throw new Error('disk error')
          const diff = await handler(event, payload) as { text?: { patchText?: string | null; patchCacheKey?: string | null } | null }
          const patchText = '--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-cut off\n'
          return diff.text ? { ...diff, text: { ...diff.text, patchText, patchCacheKey: 'broken' } } : diff
        })
      }
    }, failure)
    await page.getByRole('button', { name: 'Reload compare', exact: true }).click()
    const row = page.locator('.directory-code-view-host').getByText(message)
    await expect(row).toBeVisible()
    await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
    await expect(row).toHaveCount(0)
  })
}

test('starts with open files when other folders are compared', async () => {
  const other = join(root, 'other')
  await mkdir(other)
  await writeFile(join(other, 'app.ts'), 'export const message = "other"\n')
  const collapsed = page.getByRole('button', { name: 'Expand file diff', exact: true })
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  await expect(collapsed).toHaveCount(1)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  const path = page.getByPlaceholder('Enter a file or folder path').last()
  await path.fill(other)
  await path.press('Enter')
  await expect(page.locator('.path-input').last()).toHaveAttribute('title', other)
  await page.locator('.setup-compare-button').click()
  await expect(page.getByRole('button', { name: 'Collapse file diff', exact: true })).toHaveCount(1)
  await expect(page.locator('.directory-code-view-host').getByText('"other"', { exact: true })).toBeVisible()
  await expect(collapsed).toHaveCount(0)
})

test('shows and hides the Update button when the update check ends on an idle compare screen', async () => {
  const update = page.locator('.update-indicator')
  for (const kind of ['available', 'upToDate']) {
    await app.evaluate(({ ipcMain }, kind) => {
      const state = globalThis as unknown as { checks: number; answer: () => void }
      state.checks = 0
      const answered = new Promise<void>((resolve) => { state.answer = resolve })
      ipcMain.removeHandler('diffly:checkForUpdates')
      ipcMain.handle('diffly:checkForUpdates', async () => {
        state.checks += 1
        await answered
        const metadata = { version: '99.0.0', currentVersion: '1.0.0', body: null, date: null }
        return { kind, available: kind === 'available', metadata, message: null }
      })
    }, kind)
    // The app checks for updates a few seconds after it has loaded.
    await reloadPage()
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { checks: number }).checks)).toBe(1)
    await expect(update).toHaveCount(0)
    await app.evaluate(() => (globalThis as unknown as { answer: () => void }).answer())
    // The answer has arrived once it is stored.
    await expect.poll(async () => (await page.evaluate(() => window.diffly.loadSessionState()))?.lastUpdateStatus).toBe(kind)
    if (kind === 'available') await expect(update).toHaveAttribute('title', /^Update available: 99\.0\.0\./)
    else await expect(update).toHaveCount(0)
  }
})

test('switches editable files without losing unsaved drafts or comparing the wrong side', async () => {
  await writeFile(join(left, 'second.ts'), 'export const second = "before"\n')
  await writeFile(join(right, 'second.ts'), 'export const second = "after"\n')
  await page.getByRole('button', { name: 'Reload compare', exact: true }).click()
  await page.getByRole('treeitem', { name: /second.ts/ }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  let editor = page.getByRole('region', { name: /Editing.*second.ts/ })
  await expect(editor.getByText('"before"', { exact: true })).toBeVisible()
  await editor.locator('[contenteditable="true"]').first().click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// second draft')
  await page.getByRole('treeitem', { name: /app.ts/ }).click()
  editor = page.getByRole('region', { name: /Editing.*app.ts/ })
  await expect(editor.getByText('"old"', { exact: true })).toBeVisible()
  await page.getByRole('treeitem', { name: /second.ts/ }).click()
  editor = page.getByRole('region', { name: /Editing.*second.ts/ })
  await expect(editor.getByText('// second draft', { exact: true })).toBeVisible()
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'second.ts'), 'utf8')).toContain('// second draft')
  expect(await readFile(join(left, 'second.ts'), 'utf8')).toBe('export const second = "before"\n')
})

test('previews and applies a revision-checked workspace replacement', async () => {
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await panel.getByPlaceholder('Search comparison').fill('new')
  await panel.getByRole('button', { name: 'Replace…' }).click()
  await panel.getByPlaceholder('Replace with').fill('updated')
  await panel.getByRole('button', { name: 'Preview', exact: true }).click()
  await expect(panel.getByText('1 replacements in 1 files')).toBeVisible()
  await panel.getByRole('button', { name: 'Replace in 1 files' }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('updated')
  await expect.poll(() => readFile(join(left, 'app.ts'), 'utf8')).toContain('old')
})

test('creates, replies to, resolves, and reopens a persistent review thread', async () => {
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  const review = page.getByRole('region', { name: 'Review threads' })
  await review.getByPlaceholder('Add a multiline review comment…').fill('Please verify this change.')
  await review.getByRole('button', { name: 'Start thread' }).click()
  await expect(review.getByText('Please verify this change.')).toBeVisible()
  await review.getByPlaceholder('Reply…').fill('Verified.')
  await review.getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(review.getByText('Verified.')).toBeVisible()
  await review.getByRole('button', { name: 'Resolve', exact: true }).click()
  await review.getByRole('combobox', { name: 'Filter review threads' }).selectOption('resolved')
  await review.getByRole('button', { name: 'Reopen', exact: true }).click()
  // The thread leaves this list once it is saved as open.
  await expect(review.getByText('No resolved threads.')).toBeVisible()

  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  await launchWorkspace()
  const restored = page.getByRole('region', { name: 'Review threads' })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  await expect(restored.getByText('Please verify this change.')).toBeVisible()
  await expect(restored.getByText('Verified.')).toBeVisible()
})

test('guards window close while an editor draft is dirty', async () => {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editable = page.locator('[contenteditable="true"]').first()
  await editable.click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// unsaved')

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  const dialog = page.getByRole('dialog', { name: 'Unsaved changes' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('region', { name: /Editing/ })).toBeVisible()

  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  const closed = page.waitForEvent('close')
  await dialog.getByRole('button', { name: 'Discard All', exact: true })
    .evaluate((button) => (button as HTMLButtonElement).click())
    .catch(() => undefined)
  await closed
})

test('forgets the draft of a saved file and still notices changes by other programs', async () => {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing/ })
  await editor.locator('[contenteditable="true"]').first().click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// saved text')
  await expect.poll(storedDraftCount).toBe(1)
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('// saved text')
  await expect.poll(storedDraftCount).toBe(0)

  await writeFile(join(right, 'app.ts'), 'export const message = "from another program"\n')
  await expect(editor.getByText('"from another program"', { exact: true })).toBeVisible()
})

for (const [size, length, line] of [['small', 60, 30], ['large', 600, 300]] as const) {
  test(`goes on typing at the same text after another program has changed a ${size} file`, async () => {
    const path = join(right, 'app.ts')
    const lines = Array.from({ length }, (_, index) => `const value${index + 1} = ${index + 1}`)
    await writeFile(join(left, 'app.ts'), lines.join('\n'))
    await writeFile(path, lines.join('\n').replace('const value1 =', 'let value1 ='))
    await reloadPage()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.getByRole('region', { name: /Editing/ })
    const host = editor.locator('.workspace-editor-host')
    const row = editor.locator('[contenteditable="true"] [data-line]').filter({ hasText: `const value${line} ` })
    const caret = editor.locator('[data-caret]')
    // Neither of them has a box for a moment while the file is drawn again.
    const top = async () => (await row.boundingBox())?.y ?? Infinity
    const caretInRow = async () => Math.abs(((await caret.boundingBox())?.y ?? Infinity) - ((await row.boundingBox())?.y ?? 0)) < 3
    const save = async () => {
      await editor.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(editor.getByText('Saved', { exact: true })).toBeVisible()
    }
    const saved = async () => (await readFile(path, 'utf8')).split('\n').findIndex((text) => text.startsWith(`const value${line} `))
    await expect(caret).toBeVisible()
    await expect(async () => {
      await host.evaluate((element, share) => { element.scrollTop = element.scrollHeight * share - element.clientHeight / 2 }, line / length)
      await expect(row).toBeInViewport({ timeout: 500 })
    }).toPass()
    await row.click({ position: { x: (await row.boundingBox())!.width - 10, y: 5 } })
    await expect.poll(caretInRow).toBe(true)
    await page.keyboard.type(' one')
    await expect(row).toHaveText(`const value${line} = ${line} one`)
    await save()
    await expect.poll(top).toBeLessThan(Infinity)
    const before = await top()

    await writeFile(path, `// new\n// new too\n${await readFile(path, 'utf8')}`.replace(`value${line + 3} `, 'changed '))
    await expect(row).toHaveAttribute('data-line', String(line + 2))
    await expect.poll(caretInRow).toBe(true)
    await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(3)
    await page.keyboard.type(' two')
    await expect(row).toHaveText(`const value${line} = ${line} one two`)

    for (const view of ['File', 'Diff']) {
      await editor.getByRole('button', { name: view, exact: true }).click()
      // Right behind the click: the letters must not get lost while the file is drawn again.
      await page.keyboard.type(` ${view}`)
      await expect(row).toHaveText(new RegExp(` ${view}$`))
      await expect.poll(caretInRow).toBe(true)
    }
    await save()

    // The next letter also goes to a caret that has scrolled out of view, and the view stays until then.
    await host.evaluate((element) => { element.scrollTop = 0 })
    await writeFile(path, (await readFile(path, 'utf8')).replace('// new\n', '// newer\n'))
    await expect(editor.getByText('// newer', { exact: true })).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('DIFFS-CONTAINER')
    expect(await host.evaluate((element) => element.scrollTop)).toBeLessThan(3)
    await page.keyboard.type(' last')
    await expect(row).toHaveText(`const value${line} = ${line} one two File Diff last`)
    await expect(caret).toBeInViewport()
    await save()
    expect(await saved()).toBe(line + 1)
  })
}

test('types into the line that was clicked in the File view after lines were added, removed and pasted', async () => {
  const path = join(right, 'app.ts')
  let lines = Array.from({ length: 40 }, (_, index) => `const value${index + 1} = ${index + 1}`)
  await writeFile(path, lines.join('\n'))
  await reloadPage()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing/ })
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await editor.getByRole('button', { name: 'File', exact: true }).click()
  const rows = editor.locator('[contenteditable="true"] [data-line]')
  const numbers = editor.locator('[data-gutter] [data-column-number]')
  const click = async (line: number) => {
    const row = rows.nth(line - 1)
    await row.click({ position: { x: (await row.boundingBox())!.width - 10, y: 5 } })
    await expect(row).toHaveAttribute('data-editor-active-line')
  }
  const expectLines = async (next: string[]) => {
    lines = next
    await expect(rows).toHaveText(lines)
    await expect(numbers).toHaveText(lines.map((_, index) => String(index + 1)))
  }
  const undo = (undone: string[]) => editor.getByRole('button', { name: 'Undo', exact: true }).click().then(() => expectLines(undone))

  await click(10)
  await page.keyboard.press('Enter')
  await expectLines(lines.toSpliced(10, 0, ''))
  await click(13)
  await page.keyboard.type(' typed')
  await expectLines(lines.with(12, `${lines[12]} typed`))

  const before = lines
  await click(5)
  await app.evaluate(({ clipboard }) => clipboard.writeText('\nfirst\nsecond\nthird'))
  await page.keyboard.press('ControlOrMeta+V')
  await expectLines(lines.toSpliced(5, 0, 'first', 'second', 'third'))
  await undo(before)

  // One cursor in each of two lines.
  await rows.nth(2).click({ position: { x: 10, y: 5 } })
  await expect(rows.nth(2)).toHaveAttribute('data-editor-active-line')
  await page.keyboard.press('ControlOrMeta+D')
  await expect(editor.locator('[data-selection-range]')).not.toHaveCount(0)
  // The browser reports the selection some frames later, and a second key before that would select the same word again.
  await waitForFrames()
  await page.keyboard.press('ControlOrMeta+D')
  await expect(editor.locator('[data-caret]')).toHaveCount(2)
  await page.keyboard.press('Enter')
  await expectLines(lines.toSpliced(2, 2, '', ' value3 = 3', '', ' value4 = 4'))
  await undo(before)
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(path, 'utf8')).toBe(before.join('\n'))
})

test('keeps the caret when another program empties the file before it writes the new text', async () => {
  const path = join(right, 'app.ts')
  const lines = Array.from({ length: 60 }, (_, index) => `const value${index + 1} = ${index + 1}\n`)
  await writeFile(path, lines.join(''))
  await reloadPage()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing/ })
  const text = editor.locator('[contenteditable="true"]')
  const row = text.locator('[data-line]').filter({ hasText: 'const value30 ' })
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await row.click({ position: { x: (await row.boundingBox())!.width - 10, y: 5 } })
  await expect(row).toHaveAttribute('data-editor-active-line')
  await writeFile(path, '')
  await expect(text).not.toContainText('value')
  await writeFile(path, `// new\n${lines.join('')}`)
  await expect(row).toHaveAttribute('data-editor-active-line')
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await page.keyboard.type(' typed')
  await expect(row).toHaveText('const value30 = 30 typed')
})

test('recovers a debounced editor draft after an unclean shutdown', async () => {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editable = page.locator('[contenteditable="true"]').first()
  await editable.click()
  await page.keyboard.press(editorEndShortcut)
  await page.keyboard.type('// crash draft')

  await expect.poll(storedDraftCount).toBe(1)
  // On a slow machine an earlier save may hold only a part of the text.
  const drafts = join(root, 'user-data', 'drafts')
  await expect.poll(async () => {
    try {
      const { drafts: [draft] } = JSON.parse(await readFile(join(drafts, 'manifest.json'), 'utf8')) as { drafts: { id: string }[] }
      return await readFile(join(drafts, `${draft!.id}.draft`), 'utf8')
    } catch {
      return ''
    }
  }).toContain('// crash draft')

  await crashApp(app, join(root, 'user-data'))
  await launchWorkspace()

  const recovery = page.getByRole('dialog', { name: /unsaved document.*recovered/i })
  await expect(recovery).toBeVisible()
  await recovery.getByRole('button', { name: 'Restore all', exact: true }).click()
  const restored = page.getByRole('region', { name: /Editing/ })
  await expect(restored).toBeVisible()
  await expect(restored.locator('[contenteditable="true"]').first()).toContainText('// crash draft')
})

test('does not save a restored draft over lines that another program has written since', async () => {
  const path = join(right, 'app.ts')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.type('// typed ')
  await expect.poll(storedDraftCount).toBe(1)
  await crashApp(app, join(root, 'user-data'))
  const foreign = `// another program\n${await readFile(path, 'utf8')}`
  await writeFile(path, foreign)
  await launchWorkspace()
  await page.getByRole('dialog', { name: /unsaved document.*recovered/i }).getByRole('button', { name: 'Restore all', exact: true }).click()

  const editor = page.getByRole('region', { name: /Editing/ })
  await expect(editor.getByText('This file changed on disk. Your unsaved edits are preserved.')).toBeVisible()
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(editor.getByText('STALE_DOCUMENT')).toBeVisible()
  await expect(editor.locator('[contenteditable="true"]')).toContainText('// typed')
  await expect(editor.getByRole('button', { name: 'Save a copy…', exact: true })).toBeVisible()
  expect(await readFile(path, 'utf8')).toBe(foreign)
})

for (const [way, open] of [
  ['a reload', () => page.keyboard.press('F5')],
  ['closing the window', () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())],
] as const) {
  test(`changes no file under the question about unsaved text of ${way}`, async () => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('.workspace-editor')
    const text = editor.locator('[contenteditable="true"]')
    await expect(editor.locator('[data-caret]')).toBeVisible()
    await page.keyboard.type('// typed ')
    const before = await text.innerText()
    await open()
    const dialog = page.getByRole('dialog', { name: /Unsaved changes/ })
    await expect(dialog).toBeFocused()
    for (const key of ['Enter', 'Space', 'x', 'Delete', 'Escape']) await page.keyboard.press(key)
    // Around once: the four buttons, and back to the dialog.
    for (const name of ['Save All', 'Discard All', 'Review Files', 'Cancel']) {
      await page.keyboard.press('Tab')
      await expect(dialog.getByRole('button', { name, exact: true })).toBeFocused()
    }
    await page.keyboard.press('Tab')
    await expect.poll(() => dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true)
    expect(await text.innerText()).toBe(before)

    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(editor.locator('[data-caret]')).toBeVisible()
    await page.keyboard.type('on')
    await expect(text).toContainText('// typed on')
  })
}

test('changes no file under the question about recovered text, which comes back with a reload', async () => {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.type('// typed ')
  await expect.poll(storedDraftCount).toBe(1)
  await crashApp(app, join(root, 'user-data'))
  await launchWorkspace()
  const dialog = page.getByRole('dialog', { name: /recovered/ })
  await expect(dialog).toBeFocused()
  await dialog.getByRole('button', { name: 'Later', exact: true }).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]')
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  const before = await text.innerText()

  await page.keyboard.press('F5')
  await expect(dialog).toBeVisible()
  await expect(text).toBeVisible()
  // The editor used to take the focus some frames later.
  await page.waitForTimeout(500)
  await expect(dialog).toBeFocused()
  for (const key of ['Enter', 'Space', 'x', 'Delete']) await page.keyboard.press(key)
  expect(await text.innerText()).toBe(before)
  await dialog.getByRole('button', { name: 'Later', exact: true }).click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.type('// on ')
  await expect(text).toContainText('// on ')
})

test('goes on typing into the search while another program changes the open file', async () => {
  const path = join(right, 'app.ts')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]')
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const input = page.getByPlaceholder('Search comparison')
  await input.click()
  await page.keyboard.type('mes')
  const foreign = `// another program\n${await readFile(path, 'utf8')}`
  await writeFile(path, foreign)
  await expect(text).toContainText('// another program')
  // The editor used to take the focus some frames later.
  await waitForFrames()
  await waitForFrames()
  await page.keyboard.type('sage')
  await expect(input).toHaveValue('message')
  await expect(text).not.toContainText('sage// another')
  await expect(page.locator('.workspace-editor').getByText('Saved', { exact: true })).toBeVisible()
})

test('reviews inline with gutter comments, replies, and local hunk confirmation', async () => {
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('complementary', { name: 'Review workspace' })).toHaveCount(0)
  const commentInput = await openCommentForm(page.locator('[data-column-number]').first())
  await commentInput.fill('Inline review\nSecond line')
  await page.getByRole('button', { name: 'Save comment', exact: true }).click()
  const thread = page.getByRole('region', { name: 'Review thread', exact: true })
  await expect(thread.getByText('Inline review', { exact: false })).toBeVisible()
  await thread.getByRole('textbox', { name: 'Reply', exact: true }).fill('Checked locally')
  await thread.getByRole('button', { name: 'Reply', exact: true }).click()
  await expect(thread.getByText('Checked locally')).toBeVisible()
  await thread.getByRole('button', { name: 'Resolve', exact: true }).click()
  await expect(thread.getByRole('button', { name: 'Reopen', exact: true })).toBeVisible()
  await thread.getByRole('button', { name: 'Reopen', exact: true }).click()
  // Reopening draws all actions again, which would drop an open confirm question.
  await expect(thread.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Copy left → right', exact: true }).click()
  expect(await readFile(join(right, 'app.ts'), 'utf8')).toContain('new')
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('old')
})
test('loads the change buttons only while Review is open and keeps comments and drafts', async () => {
  await writeFile(join(left, 'second.ts'), 'before\n')
  await writeFile(join(right, 'second.ts'), 'after\n')
  await recordReviewLoads()
  await reloadPage()
  const file = (name: string) => page.locator('diffs-container').filter({ has: page.locator(`[data-diffly-entry-path="${name}"]`) })
  const buttons = (name: string) => file(name).locator('.diffly-hunk-actions')
  const review = page.getByRole('button', { name: 'Review', exact: true })
  for (const name of ['app.ts', 'second.ts']) {
    const threads = await reviewLoadCount('listThreads')
    await page.locator(`.directory-tree-host button[data-item-path="${name}"]`).click()
    if (name === 'second.ts') await expect.poll(() => reviewLoadCount('listThreads')).toBeGreaterThan(threads)
    await expect(file(name).locator('[data-line]').first()).toBeVisible()
  }
  await expect(page.locator('.diffly-hunk-actions')).toHaveCount(0)
  expect(await reviewLoadCount('listHunks')).toBe(0)

  // Close Review again before the buttons of both files are loaded, or fail to load.
  for (const [index, failed] of [true, false].entries()) {
    await holdReviewLoads('listHunks')
    await review.click()
    await expect.poll(() => reviewLoadCount('listHunks')).toBe(2 * (index + 1))
    await review.click()
    await expect(review).toHaveAttribute('aria-pressed', 'false')
    await holdReviewLoads(null)
    await releaseReviewLoads(2, failed)
    await expect(page.locator('.diffly-hunk-actions:visible')).toHaveCount(0)
  }

  await review.click()
  await expect(buttons('second.ts')).toBeVisible()
  await expect(buttons('app.ts')).toBeVisible()

  expect(await reviewLoadCount('listHunks')).toBe(4)

  await (await openCommentForm(file('second.ts').locator('[data-column-number]').first())).fill('Saved comment')
  await page.getByRole('button', { name: 'Save comment', exact: true }).click()
  const thread = page.getByRole('region', { name: 'Review thread', exact: true })
  const reply = thread.getByRole('textbox', { name: 'Reply', exact: true })
  await reply.fill('Half a reply')
  const draft = await openCommentForm(file('app.ts').locator('[data-column-number]').first())
  await draft.fill('Half a comment')
  for (const pressed of ['false', 'true']) {
    await review.click()
    await expect(review).toHaveAttribute('aria-pressed', pressed)
    for (const name of ['app.ts', 'second.ts']) await expect(buttons(name)).toBeVisible({ visible: pressed === 'true' })
    await expect(thread.getByText('Saved comment')).toBeVisible()
    await expect(reply).toHaveValue('Half a reply')
    await expect(draft).toHaveValue('Half a comment')
  }
})

test('loads the change buttons of a file comparison only while Review is open', async () => {
  await recordReviewLoads()
  await openFileComparison()
  await expect.poll(() => reviewLoadCount('listThreads')).toBeGreaterThan(0)
  expect(await reviewLoadCount('listHunks')).toBe(0)

  const review = page.getByRole('button', { name: 'Review', exact: true })
  const buttons = page.locator('.diffly-hunk-actions')
  await holdReviewLoads('listHunks')
  await review.click()
  await expect.poll(() => reviewLoadCount('listHunks')).toBe(1)
  await review.click()
  await holdReviewLoads(null)
  await releaseReviewLoads(1)
  await expect(buttons).toBeHidden()
  await review.click()
  await expect(buttons).toBeVisible()

  const draft = await openCommentForm(page.locator('[data-column-number]').first())
  await draft.fill('Half a comment')
  await review.click()
  await expect(buttons).toBeHidden()
  await expect(draft).toHaveValue('Half a comment')
  await review.click()
  await expect(buttons).toBeVisible()
  await expect(draft).toHaveValue('Half a comment')
})

for (const view of ['folder', 'file'] as const) {
  test(`keeps the comment boxes of a ${view} comparison when Review opens and closes`, async () => {
    const lines = (text: string) => Array.from({ length: 200 }, (_, line) => `${text} ${line}\n`).join('')
    await writeFile(join(left, 'app.ts'), lines('before'))
    await writeFile(join(right, 'app.ts'), lines('after'))
    await recordReviewLoads()
    if (view === 'folder') await reloadPage()
    else await openFileComparison()
    const host = page.locator(view === 'folder' ? '.directory-code-view-host' : '.pierre-diff-host')
    // Diffs that are still loading can move the view back.
    const scrollTo = (top: number, target: Locator) => expect(async () => {
      await host.evaluate((element, top) => { element.scrollTop = top }, top)
      await waitForFrames()
      await expect(target).toBeInViewport({ timeout: 500 })
    }).toPass()
    const topLine = page.locator('[data-column-number="3"]').first()
    const lastLine = page.locator('[data-column-number="200"]').last()
    const review = page.getByRole('button', { name: 'Review', exact: true })
    const buttons = page.locator('.diffly-hunk-actions')
    await expect(host.locator('[data-line]').first()).toBeVisible()
    const threadLoads = await reviewLoadCount('listThreads')
    await holdReviewLoads('listThreads')
    await review.click()
    await expect.poll(() => reviewLoadCount('listThreads')).toBeGreaterThan(threadLoads)
    await holdReviewLoads(null)

    // The buttons are at the last line. A comment there goes above them.
    await scrollTo(1e6, lastLine)
    await (await openCommentForm(lastLine)).fill('Saved comment')
    await page.getByRole('button', { name: 'Save comment', exact: true }).click()
    const thread = page.getByRole('region', { name: 'Review thread', exact: true })
    const reply = thread.getByRole('textbox', { name: 'Reply', exact: true })
    await expect(buttons).toBeVisible()
    await reply.fill('Half a reply')
    // This response is older than the comment and does not contain it.
    await releaseReviewLoads(1)
    await expect(reply).toHaveValue('Half a reply')
    const expectButtonsBelowComment = async () => {
      const [buttonsBox, threadBox] = [await buttons.boundingBox(), await thread.boundingBox()]
      expect(buttonsBox!.y).toBeGreaterThanOrEqual(threadBox!.y + threadBox!.height)
    }
    await expectButtonsBelowComment()

    // A draft must not reset the buttons, which ask for confirmation here.
    await buttons.getByRole('button', { name: 'Copy left → right', exact: true }).click()
    await scrollTo(0, topLine)
    // The comment button stays at the selected line.
    await topLine.click()
    await (await openCommentForm(topLine)).fill('Half a comment')
    // Not by role: the draft is out of view later.
    const draft = page.locator('.diffly-comment-composer textarea')
    if (view === 'file') await expect(buttons.locator('button', { hasText: 'Confirm' })).toHaveCount(1)

    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('diffly:review:reply')
      ipcMain.handle('diffly:review:reply', () => { throw new Error('Reply failed') })
    })
    await scrollTo(1e6, lastLine)
    await thread.getByRole('button', { name: 'Reply', exact: true }).click()
    await expect(thread.getByRole('alert')).toContainText('Reply failed')

    await review.focus()
    const top = await host.evaluate((element) => element.scrollTop)
    expect(top).toBeGreaterThan(1000)
    for (const open of [false, true, false]) {
      await page.keyboard.press('Space')
      await expect(review).toHaveAttribute('aria-pressed', String(open))
      await expect(buttons).toBeVisible({ visible: open })
      await waitForFrames()
      await expect(review).toBeFocused()
      expect(Math.abs(await host.evaluate((element) => element.scrollTop) - top)).toBeLessThan(50)
      await expect(draft).toHaveValue('Half a comment')
      await expect(reply).toHaveValue('Half a reply')
      await expect(thread.getByRole('alert')).toContainText('Reply failed')
    }

    // Typing goes on while the buttons load.
    if (view === 'folder') await reloadPage()
    else {
      await page.reload()
      await page.locator('.setup-launcher').getByRole('button', { name: 'Compare', exact: true }).click()
    }
    await expect(host.locator('[data-line]').first()).toBeVisible()
    await scrollTo(1e6, lastLine)
    await expect(thread).toBeVisible()
    await expect(buttons).toHaveCount(0)
    await expect(reply).toHaveValue('Half a reply')
    await holdReviewLoads('listHunks')
    await review.click()
    await reply.fill('Typed')
    await holdReviewLoads(null)
    await releaseReviewLoads(1)
    await expect(buttons).toHaveCount(1)
    await waitForFrames()
    await page.keyboard.type(' on')
    await expect(reply).toHaveValue('Typed on')
    await expectButtonsBelowComment()
  })
}

for (const view of ['folder', 'file'] as const) {
  test(`sends a comment to the line that was on screen when a file of a ${view} comparison has changed since`, async () => {
    const { before, after } = commentedVersions()
    await writeFile(join(left, 'app.ts'), before)
    await writeFile(join(right, 'app.ts'), after)
    if (view === 'folder') await reloadPage()
    else await openFileComparison()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await expectCommentsAtSeenLines(page, join(right, 'app.ts'), after)
  })
}

test('keeps a comment beside a line that was typed right before a reload or a restart', async () => {
  const input = () => page.getByRole('textbox', { name: 'Comment', exact: true })
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await openCommentForm(page.locator('[data-column-number]').first())
  await input().fill('typed beside a line')
  await reloadAndWait(page)
  await expect(input()).toHaveValue('typed beside a line')

  await input().fill('typed before a restart')
  await expect.poll(savedReviews).toContain('typed before a restart')
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  await launchWorkspace()
  await expect(input()).toHaveValue('typed before a restart')

  // Sent or cancelled text does not come back.
  await page.getByRole('button', { name: 'Save comment', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Review thread', exact: true }).getByText('typed before a restart')).toBeVisible()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await openCommentForm(page.locator('[data-column-number]').last())
  await input().fill('cancelled')
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await reloadAndWait(page)
  await expect(page.getByRole('region', { name: 'Review thread', exact: true })).toBeVisible()
  await expect(input()).toHaveCount(0)
})

test('keeps replies beside a line after Edit and a restart until they are sent', async () => {
  const threads = () => page.getByRole('region', { name: 'Review thread', exact: true })
  const reply = (index: number) => threads().nth(index).getByRole('textbox', { name: 'Reply', exact: true })
  const click = (name: string, scope: Page | Locator = page) => scope.getByRole('button', { name, exact: true }).click()
  await click('Review')
  for (const [index, line] of (['first', 'last'] as const).entries()) {
    await (await openCommentForm(page.locator('[data-column-number]')[line]())).fill(`Comment ${index}`)
    await click('Save comment')
    await expect(threads()).toHaveCount(index + 1)
  }
  await reply(0).fill('First reply')
  await reply(1).fill('Second reply')

  await click('Edit')
  await expect(page.getByRole('region', { name: /Editing/ })).toBeVisible()
  await click('Edit')
  await expect(reply(0)).toHaveValue('First reply')
  await expect(reply(1)).toHaveValue('Second reply')

  await click('Resolve', threads().first())
  await expect(threads().first().getByRole('button', { name: 'Reopen', exact: true })).toBeVisible()
  await expect.poll(savedReviews).toContain('Second reply')
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  await launchWorkspace()
  await expect(reply(1)).toHaveValue('Second reply')
  await click('Reopen', threads().first())
  await expect(reply(0)).toHaveValue('First reply')
  await expect(reply(1)).toHaveValue('Second reply')

  // The list of comments has its own text for the same comment.
  await click('Review')
  await click('Comments')
  const inList = page.getByRole('region', { name: 'Review threads' }).locator('article').filter({ hasText: 'Comment 0' }).getByPlaceholder('Reply…')
  await expect(inList).toHaveValue('')
  await inList.fill('Typed in the list')
  await click('Reply', threads().first())
  await expect(threads().first().getByText('First reply')).toBeVisible()
  await reloadAndWait(page)
  await expect(reply(1)).toHaveValue('Second reply')
  await expect(reply(0)).toHaveValue('')
  await expect(inList).toHaveValue('Typed in the list')
})

/** Opens the list of comments, whatever closed it. */
async function openComments() {
  const list = page.getByRole('region', { name: 'Review threads' })
  const review = page.getByRole('button', { name: 'Review', exact: true })
  if (await review.getAttribute('aria-pressed') !== 'true') await review.click()
  const comments = page.getByRole('button', { name: 'Comments', exact: true })
  await expect(comments).toBeVisible()
  if (await comments.getAttribute('aria-pressed') !== 'true') await comments.click()
  await expect(list).toBeVisible()
  return list
}

async function startThreads(...texts: string[]) {
  const list = await openComments()
  for (const [index, text] of texts.entries()) {
    await list.getByPlaceholder('Add a multiline review comment…').fill(text)
    await list.getByRole('button', { name: 'Start thread' }).click()
    await expect(list.locator('.comment')).toHaveCount(index + 1)
  }
  return list.locator('.comment')
}

for (const way of ['Search', 'Edit', 'a restart'] as const) test(`keeps the started edit of a comment after ${way}`, async () => {
  let comment = await startThreads('Old text')
  await comment.getByRole('button', { name: 'Edit', exact: true }).click()
  await comment.getByRole('textbox').fill('Half an edit')

  if (way === 'a restart') {
    await expect.poll(savedReviews).toContain('Half an edit')
    await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
    await app.close().catch(() => undefined)
    await launchWorkspace()
  } else {
    const button = page.locator('.toolbar-button', { hasText: new RegExp(`^\\s*${way}\\s*$`) })
    await button.click()
    await expect(comment).toHaveCount(0)
    await button.click()
  }
  comment = (await openComments()).locator('.comment')
  await expect(comment.getByRole('textbox')).toHaveValue('Half an edit')

  // The comment itself is unchanged until Save.
  await comment.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(comment.getByText('Old text')).toBeVisible()
})

test('keeps two started edits apart until each is saved or cancelled', async () => {
  const comments = await startThreads('First', 'Second')
  const click = (index: number, name: string) => comments.nth(index).getByRole('button', { name, exact: true }).click()
  const text = (index: number) => comments.nth(index).getByRole('textbox')
  const closeAndOpen = async () => {
    await page.getByRole('button', { name: 'Comments', exact: true }).click()
    await expect(comments).toHaveCount(0)
    await openComments()
    await expect(comments).toHaveCount(2)
  }
  for (const [index, body] of ['First edit', 'Second edit'].entries()) {
    await click(index, 'Edit')
    await text(index).fill(body)
  }
  await closeAndOpen()
  await expect(text(0)).toHaveValue('First edit')
  await expect(text(1)).toHaveValue('Second edit')

  // The first Save fails, and the second one waits.
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const edit = handlers.get('diffly:review:editComment')!
    const released = new Promise<void>((release) => Object.assign(globalThis, { releaseEdit: release }))
    handlers.set('diffly:review:editComment', () => {
      handlers.set('diffly:review:editComment', async (event, payload) => {
        await released
        return edit(event, payload)
      })
      throw new Error('Edit failed')
    })
  })
  await click(0, 'Save')
  await expect(page.getByRole('region', { name: 'Review threads' }).getByText('Edit failed')).toBeVisible()
  await reloadAndWait(page)
  await expect(text(0)).toHaveValue('First edit')
  await expect(text(1)).toHaveValue('Second edit')
  rendererErrors = []

  await click(0, 'Save')
  await text(0).fill('First edit and more')
  await app.evaluate(() => (globalThis as unknown as { releaseEdit(): void }).releaseEdit())
  await expect(comments.nth(0).getByText('First edit', { exact: true })).toBeVisible()
  await expect(text(0)).toHaveValue('First edit and more')
  await click(0, 'Save')
  await expect(comments.nth(0).getByText('First edit and more')).toBeVisible()
  await expect(text(0)).toHaveCount(0)
  await click(1, 'Cancel')
  await expect(comments.nth(1).getByText('Second', { exact: true })).toBeVisible()
  await closeAndOpen()
  await expect(comments.getByRole('textbox')).toHaveCount(0)
  await expect.poll(savedReviews).not.toContain('Second edit')
})

test('says so when a comment changed elsewhere after its edit was started', async () => {
  await page.evaluate(() => window.addEventListener('diffly:review-changed', (event) => {
    Object.assign(window, { reviewSession: (event as CustomEvent<{ sessionId: string }>).detail.sessionId })
  }))
  const comment = await startThreads('Old text')
  const list = page.getByRole('region', { name: 'Review threads' })
  await comment.getByRole('button', { name: 'Edit', exact: true }).click()
  await comment.getByRole('textbox').fill('My edit')

  const change = (body: string | null) => page.evaluate(async (body) => {
    const { reviewSession } = window as unknown as { reviewSession: string }
    const { bundle: { threads: [thread] } } = await window.diffly.review.export(reviewSession)
    const ids = [reviewSession, thread!.id, thread!.comments[0]!.id] as const
    if (body) await window.diffly.review.editComment(...ids, body)
    else await window.diffly.review.deleteComment(...ids)
  }, body)
  const closeAndOpen = async () => {
    await page.getByRole('button', { name: 'Comments', exact: true }).click()
    await expect(list).toHaveCount(0)
    await openComments()
  }
  await change('Newer text')
  await closeAndOpen()
  await expect(comment.getByRole('textbox')).toHaveValue('My edit')
  await expect(comment.getByText('Newer text')).toBeVisible()
  await expect(comment.getByText('Save replaces')).toBeVisible()
  await comment.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(comment.getByText('Newer text')).toBeVisible()
  await expect(comment.getByText('Save replaces')).toHaveCount(0)

  await comment.getByRole('button', { name: 'Edit', exact: true }).click()
  await comment.getByRole('textbox').fill('Edit of a deleted comment')
  await change(null)
  await closeAndOpen()
  await expect(list.getByText('No open threads.')).toBeVisible()
  await expect(comment).toHaveCount(0)
})

for (const comparison of ['folder', 'file'] as const) test(`shows a copied change and its Undo in a ${comparison} comparison`, async () => {
  if (comparison === 'file') await openFileComparison()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const changes = page.locator('.diffly-hunk-actions')
  await page.getByRole('button', { name: 'Copy left → right', exact: true }).click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(changes).toHaveCount(0)
  expect(await readFile(join(right, 'app.ts'), 'utf8')).toContain('old')
  await page.getByRole('button', { name: 'Undo last change', exact: true }).click()
  await expect(changes).toHaveCount(1)
  expect(await readFile(join(right, 'app.ts'), 'utf8')).toContain('new')
})

test('copies just one visible block when nearby changes share a patch hunk', async () => {
  await writeFile(join(left, 'app.ts'), 'context\nold first\nunchanged\nold second\ntail\n')
  await writeFile(join(right, 'app.ts'), 'context\nnew first\nunchanged\nnew second\ntail\n')
  await reloadPage()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Accept left', exact: true })).toHaveCount(0)
  const changes = page.locator('.diffly-hunk-actions')
  await expect(changes).toHaveCount(2)
  await changes.last().getByRole('button', { name: 'Copy left → right', exact: true }).click()
  await changes.last().getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8'))
    .toBe('context\nnew first\nunchanged\nold second\ntail\n')
  await expect(changes).toHaveCount(1)
  await page.getByRole('button', { name: 'Undo last change', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('new second')
  await expect(changes).toHaveCount(2)
})
test('keeps the change buttons of two compared files after one change was copied', async () => {
  await writeFile(join(left, 'app.ts'), 'context\nold first\nunchanged\nold second\ntail\n')
  await writeFile(join(right, 'app.ts'), 'context\nnew first\nunchanged\nnew second\ntail\n')
  await compareFilesAfterFolders()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const changes = page.locator('.diffly-hunk-actions')
  await expect(changes).toHaveCount(2)
  await changes.last().getByRole('button', { name: 'Copy left → right', exact: true }).click()
  await changes.last().getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toContain('old second')
  await expect(changes).toHaveCount(1)
  await changes.getByRole('button', { name: 'Copy left → right', exact: true }).click()
  await changes.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(() => readFile(join(right, 'app.ts'), 'utf8')).toBe(await readFile(join(left, 'app.ts'), 'utf8'))
})
for (const length of [300, 3000]) test(`shows copied changes of ${length} compared lines before their colors arrive`, async () => {
  const content = (side: string) => Array.from({ length }, (_, index) =>
    `const value${index} = '${index % 10 === 5 && index > 200 && index < 250 ? side : 'same'}'\n`).join('')
  await writeFile(join(left, 'app.ts'), content('before'))
  await writeFile(join(right, 'app.ts'), content('after'))
  const highlighting = await holdHighlighting(page)
  await openFileComparison()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const host = page.locator('.pierre-diff-host')
  const changes = page.locator('.diffly-hunk-actions')
  const oldText = host.locator('[data-line]').filter({ hasText: 'after' })
  await expect(host.locator('[data-line] [style]').first()).toBeVisible()
  await expect(changes).toHaveCount(5)
  await changes.first().scrollIntoViewIfNeeded()
  const scrollTop = await host.evaluate((element) => element.scrollTop)

  await highlighting.hold()
  for (const left of [4, 3, 2]) {
    await changes.first().getByRole('button', { name: 'Copy left → right', exact: true }).click()
    await changes.first().getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(oldText).toHaveCount(left)
    await expect(changes).toHaveCount(left)
    await expect.poll(highlighting.waiting).toBeGreaterThan(0)
  }
  // These colors belong to the text after the first copy.
  await highlighting.releaseFirst()
  await expect(oldText).toHaveCount(2)
  await highlighting.releaseAll()
  await expect(host.locator('[data-line] [style]').first()).toBeVisible()
  await expect(oldText).toHaveCount(2)
  expect(await host.evaluate((element) => element.scrollTop)).toBe(scrollTop)
})

test('places actions on moved and deleted text rather than unchanged context', async () => {
  const section = (name: string) => ['# ' + name, '', ...Array.from({ length: 5 }, (_, i) => name + ' paragraph ' + i), ''].join('\n')
  await writeFile(join(left, 'app.ts'), section('Alpha') + section('Beta') + section('Gamma') + section('Delta'))
  await writeFile(join(right, 'app.ts'), section('Beta') + section('Alpha') + section('Delta'))
  await reloadPage()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.locator('.diffly-hunk-actions').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete from left', exact: true }).first()).toBeVisible()
})

test('keeps the selected file in place when diffs replace their placeholders', async () => {
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  // The diff of a "long" file is taller than its placeholder, the diff of a "short" file is much shorter.
  await Promise.all(Array.from({ length: 12 }, async (_, file) => {
    const long = file % 2 === 0
    const lines = Array.from({ length: long ? 500 : 2000 }, (_, line) => `file ${file} line ${line} with some text`)
    const name = `file-${String(file).padStart(2, '0')}.txt`
    await writeFile(join(left, name), `${lines.join('\n')}\n`)
    const changed = lines.map((line, index) => (long ? index % 10 === 5 : index === 1000) ? `${line} changed` : line)
    await writeFile(join(right, name), `${changed.join('\n')}\n`)
  }))
  await launchWorkspace()
  await holdDiffLoads()
  const view = () => page.evaluate(() => {
    const host = document.querySelector('.directory-code-view-host')!
    const bounds = host.getBoundingClientRect()
    const files = [...host.querySelectorAll('diffs-container')].map((container) => {
      const toggle = container.querySelector<HTMLElement>('button[data-diffly-entry-path]')
      const { top, bottom } = container.getBoundingClientRect()
      return {
        name: toggle?.dataset.difflyEntryPath,
        collapsed: toggle?.getAttribute('aria-label') === 'Expand file diff',
        loaded: !container.hasAttribute('data-diffly-placeholder') && Boolean(container.shadowRoot?.querySelector('[data-line]')),
        top: top - bounds.top,
        // Pixels of the view below the file.
        below: bounds.bottom - bottom,
        visible: bottom > bounds.top && top < bounds.bottom,
      }
    }).filter(({ visible }) => visible)
    return { files, remaining: host.scrollHeight - host.clientHeight - host.scrollTop }
  })
  const file = async (name: string) => (await view()).files.find((item) => item.name === name)
  const select = async (name: string) => {
    await page.locator(`.directory-tree-host button[data-item-path="${name}"]`).click()
    // The file starts at the top now, or the view is at its end.
    await expect.poll(async () => {
      const selected = await file(name)
      return selected && (Math.abs(selected.top) < 40 || (await view()).remaining < 2)
    }, name).toBe(true)
    return (await file(name))!
  }
  // Only a few loads run at once, so later ones start when earlier ones are done.
  const loadVisibleFiles = () => expect.poll(async () => {
    await releaseDiffLoads()
    const { files } = await view()
    return files.length > 0 && files.every(({ loaded, collapsed }) => loaded || collapsed)
  }).toBe(true)

  // Placeholders above a file can shift it by a few pixels.
  for (const name of ['file-04.txt', 'file-07.txt']) {
    const before = await select(name)
    expect(before.loaded, name).toBe(false)
    await loadVisibleFiles()
    expect(Math.abs(((await file(name))?.top ?? Infinity) - before.top), name).toBeLessThan(40)
  }

  // The last file gets too short to stay at the top. The one above it grows and must not push it out.
  expect((await select('file-11.txt')).loaded).toBe(false)
  await loadVisibleFiles()
  expect(await file('file-10.txt')).toMatchObject({ loaded: true })
  const last = await file('file-11.txt')
  expect(last?.top).toBeGreaterThan(0)
  expect(last?.below).toBeGreaterThanOrEqual(0)
  expect((await view()).remaining).toBeLessThan(2)

  // After a small scroll up only the end of the loaded file-08 is above, without a line to hold on to.
  const scrolled = await select('file-09.txt')
  expect(scrolled.loaded).toBe(false)
  await page.locator('.directory-code-view-host').evaluate((host) => { host.scrollTop -= 20 })
  await loadVisibleFiles()
  expect(Math.abs(((await file('file-09.txt'))?.top ?? Infinity) - scrolled.top - 20)).toBeLessThan(40)

  // Expanding a file above the selected one keeps the expanded file in place.
  // Only the end of file-03 is in view then, which has no line to hold on to.
  await select('file-03.txt')
  await loadVisibleFiles()
  const toggle = page.locator('diffs-container', { has: page.locator('[data-diffly-entry-path="file-04.txt"]') })
    .getByRole('button', { name: /^(Collapse|Expand) file diff$/ })
  await toggle.dispatchEvent('click')
  await loadVisibleFiles()
  await select('file-05.txt')
  await loadVisibleFiles()
  const collapsedTop = (await file('file-05.txt'))!.top - 52
  // Both in one frame: the scroll must not make the view forget the expanded file.
  await toggle.evaluate((button: HTMLElement) => {
    document.querySelector('.directory-code-view-host')!.scrollTop -= 100
    button.click()
  })
  await expect.poll(async () => ((await file('file-04.txt'))?.below ?? 0) < 0).toBe(true)
  expect(Math.abs((await file('file-04.txt'))!.top - collapsedTop - 100)).toBeLessThan(40)
})

test('goes back to the start of the marked file when it is clicked in the tree', async () => {
  for (const side of [left, right]) {
    await mkdir(join(side, 'folder'))
    await writeFile(join(side, 'folder', 'inside.txt'), side)
  }
  await launchLongFiles()
  const row = (path: string) => page.locator(`.directory-tree-host button[data-item-path="${path}"]`)
  const marked = row('file-1.txt')
  const scrollOn = async () => {
    const { text } = await scrollInto(page, 12000)
    // Right after a scroll the page can still have the files at their old places.
    await expect.poll(async () => (await topLine(page))?.file, { message: `Went on to "${text}" first` }).not.toBe('file-1.txt')
    return lineAtRest(page)
  }
  await marked.click()
  await expectFileStart(page, 'file-1.txt')

  const line = await scrollOn()
  await marked.click({ button: 'right' })
  await expect(page.getByRole('menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await marked.press('ArrowDown')
  await marked.click({ modifiers: ['Shift'] })
  await page.getByRole('treeitem', { name: 'folder' }).click()
  await expectTopLine(page, line)
  await marked.click()
  await expectFileStart(page, 'file-1.txt')

  for (const again of [() => marked.click(), () => marked.press('Enter'), () => marked.press('Space')]) {
    await scrollOn()
    await again()
    await expectFileStart(page, 'file-1.txt')
  }
})

test('shows the same line of the same file again after the editor is closed', async () => {
  await launchLongFiles()
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  const editor = page.getByRole('region', { name: /Editing/ })
  const select = (name: string) => page.locator(`.directory-tree-host button[data-item-path="${name}"]`).click()

  await select('file-3.txt')
  await expectFileStart(page, 'file-3.txt')
  const line = await scrollInto(page, 4000)
  expect(line.file).toBe('file-3.txt')
  await edit.click()
  await expect(editor).toBeVisible()
  await edit.click()
  await expectTopLine(page, line)

  // A saved line above it moves the line down in the file, not on the screen.
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const refresh = handlers.get('diffly:refreshDiffSession')!
    handlers.set('diffly:refreshDiffSession', async (event, payload) => {
      const result = await refresh(event, payload)
      Object.assign(globalThis, { refreshed: true })
      return result
    })
  })
  await edit.click()
  await saveLineAbove(page)
  await expect.poll(() => readFile(join(right, 'file-3.txt'), 'utf8')).toMatch(/^saved above\n/)
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { refreshed?: boolean }).refreshed)).toBe(true)
  // Its response comes after the one of the refresh.
  await page.evaluate(() => window.diffly.loadSessionState())
  await waitForFrames()
  await edit.click()
  await expectTopLine(page, line)

  // Another file that is selected in the meantime decides on its own.
  await edit.click()
  await expect(editor).toBeVisible()
  await select('file-1.txt')
  await expect(page.getByRole('region', { name: /Editing.*file-1.txt/ })).toBeVisible()
  await edit.click()
  await expectFileStart(page, 'file-1.txt')
})

test('keeps the line when the refresh after a save ends after the editor is closed', async () => {
  await launchLongFiles()
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  await page.locator('.directory-tree-host button[data-item-path="file-3.txt"]').click()
  await expectFileStart(page, 'file-3.txt')
  const line = await scrollInto(page, 4000)
  await edit.click()
  await leaveEditBeforeRefresh(app, page, line, 'folder')
})

test('leaves the view alone when the user scrolls before the edited file has loaded again', async () => {
  await launchLongFiles()
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  const view = page.locator('.directory-code-view-host')
  await page.locator('.directory-tree-host button[data-item-path="file-0.txt"]').click()
  await expectFileStart(page, 'file-0.txt')
  await scrollInto(page, 4000)
  await edit.click()
  await expect(page.getByRole('region', { name: /Editing/ })).toBeVisible()
  await holdDiffLoads()
  await edit.click()
  await expect(view.locator('diffs-container[data-diffly-placeholder]').first()).toBeVisible()
  await expect.poll(waitingRequests).toBeGreaterThan(0)
  await waitForFrames()
  await view.evaluate((host) => { host.scrollTop = 300 })
  await waitForFrames()
  await expect.poll(async () => {
    await releaseDiffLoads()
    return (await topLine(page))?.file
  }).toBe('file-0.txt')
  await waitForFrames()
  // The place from before was around line 200.
  await expect.poll(async () => Number((await topLine(page))?.text?.match(/line (\d+)/)?.[1])).toBeLessThan(50)
})

test('stays at the same line when the user scrolls far down before the refresh after a save ends', async () => {
  await launchLongFiles()
  await page.locator('.directory-tree-host button[data-item-path="file-2.txt"]').click()
  await expectFileStart(page, 'file-2.txt')
  const line = await scrollInto(page, 4000)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const { release } = await leaveEditWithoutRefresh(app, page, line)
  // Further down than the placeholder of the file is tall.
  const deep = await scrollInto(page, 2000)
  expect(deep.file).toBe('file-2.txt')

  await release('refresh')
  await expect.poll(() => rightNumber(page, deep)).toBe(null)
  await release('load')
  await expectTopLine(page, deep)
})

test('stays at the same line when a change is copied', async () => {
  await launchLongFiles()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.locator('.directory-tree-host button[data-item-path="file-1.txt"]').click()
  await expectFileStart(page, 'file-1.txt')
  // Not the selected file.
  await scrollInto(page, 6000)
  const line = await scrollInto(page, 6000)
  expect(line.file).toBe('file-2.txt')
  await clickChange(page, 'Copy left → right')
  await page.getByRole('button', { name: 'Confirm', exact: true }).evaluate((button) => (button as HTMLElement).click())
  await expect.poll(async () => (await readFile(join(right, 'file-2.txt'), 'utf8')).match(/changed/g)?.length).toBe(49)
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toBeVisible()
  await expectTopLine(page, line)
})

test('keeps a file that was selected while the refresh after a save was running', async () => {
  await launchLongFiles()
  const row = (name: string) => page.locator(`.directory-tree-host button[data-item-path="${name}"]`)
  await row('file-2.txt').click()
  await expectFileStart(page, 'file-2.txt')
  const line = await scrollInto(page, 4000)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const { release } = await leaveEditWithoutRefresh(app, page, line)
  await row('file-1.txt').click()
  await expectFileStart(page, 'file-1.txt')

  await release('refresh')
  // Its response comes after the released one.
  await page.evaluate(() => window.diffly.loadSessionState())
  await waitForFrames()
  await release('load')
  await expect(row('file-1.txt')).toHaveAttribute('aria-selected', 'true')
  await expectFileStart(page, 'file-1.txt')
})

for (const height of [600, 1400]) test(`shows the search results of a folder compare in a view of ${height} pixels`, async () => {
  // The numbers of both sides differ, and most lines are folded.
  await launchLongFiles(100, 12)
  await setHeight(page, height)

  // A changed line in a file that is not loaded yet.
  await search(page, 'file-3.txt line 405 changed', 1)
  await holdDiffLoads()
  await searchResults(page).click()
  await expect.poll(waitingRequests).toBeGreaterThan(0)
  await expectInMiddle(page, 'file-3.txt line 405 changed', 418, releaseDiffLoads)

  // Folded lines, by their number on the left and on the right, near both ends of a fold and at the end of the file.
  for (const [file, line] of [[4, 250], [2, 112], [2, 498], [1, 390]] as const) {
    const text = `file-${file}.txt line ${line}`
    await search(page, text, 2)
    for (const number of [line + 1, line + 13]) {
      await searchResults(page).filter({ hasText: `:${number}` }).click()
      await expectInMiddle(page, text, line === 498 ? undefined : number, releaseDiffLoads)
    }
  }

  await search(page, ' changed', 25)
  for (let press = 0; press < 7; press += 1) await page.keyboard.press('F3')
  const last = page.locator('.workspace-search-results button.selected code')
  await expectInMiddle(page, (await last.textContent())!, undefined, releaseDiffLoads)
})

test('opens only the collapsed file of a search result', async () => {
  await launchLongFiles(100, 12)
  const closed = page.getByRole('button', { name: 'Expand file diff', exact: true })
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  await expect(closed).toHaveCount(6)
  await search(page, 'file-3.txt line 405 changed', 1)
  await searchResults(page).click()
  await expectInMiddle(page, 'file-3.txt line 405 changed', 418)

  // The file is selected already this time.
  await page.locator('diffs-container', { has: page.locator('[data-diffly-entry-path="file-3.txt"]') })
    .getByRole('button', { name: 'Collapse file diff', exact: true }).click()
  await expect(closed).toHaveCount(6)
  await searchResults(page).click()
  await expectInMiddle(page, 'file-3.txt line 405 changed', 418)
  await page.locator('.directory-code-view-host').evaluate((host) => { host.scrollTop = 0 })
  await expect(closed).toHaveCount(5)
})

test('goes on to a search result when the file below loads during the scroll', async () => {
  await launchLongFiles(100, 12)
  // The scroll takes longer, and there is always time between a new file and its first drawing.
  await page.addInitScript(() => {
    const now = performance.now.bind(performance)
    const nextFrame = window.requestAnimationFrame.bind(window)
    performance.now = () => now() / 6
    const drawAfter = (frames: number, draw: FrameRequestCallback): number =>
      nextFrame((time) => frames > 0 ? drawAfter(frames - 1, draw) : draw(time / 6))
    window.requestAnimationFrame = (draw) => drawAfter(6, draw)
  })
  await reloadPage()
  await setHeight(page, 1400)
  await search(page, 'file-3.txt line 405 changed', 1)
  await holdDiffLoads()
  await searchResults(page).click()
  const file = (name: string) => page.locator('diffs-container:not([data-diffly-placeholder])', { has: page.locator(`[data-diffly-entry-path="${name}"]`) })
  await expect.poll(async () => {
    await releaseRequests('file-3.txt')
    return file('file-3.txt').count()
  }).toBe(1)
  // The scroll from the start of the file has begun.
  await expect.poll(() => file('file-3.txt').evaluate((element) =>
    element.getBoundingClientRect().top - document.querySelector('.directory-code-view-host')!.getBoundingClientRect().top)).toBeLessThan(-5)
  await expect.poll(waitingRequests).toBeGreaterThan(0)
  await releaseRequests('file-4.txt')
  await expect(file('file-4.txt')).toHaveCount(1)
  await expectInMiddle(page, 'file-3.txt line 405 changed', 418)
})

test('shows a search result when a refresh ends before its file has loaded', async () => {
  await launchLongFiles(100, 12)
  await page.locator('.directory-tree-host button[data-item-path="file-1.txt"]').click()
  await expect.poll(async () => (await topLine(page))?.file).toBe('file-1.txt')
  const line = await scrollInto(page, 500)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const { release } = await leaveEditWithoutRefresh(app, page, line)
  await search(page, 'file-3.txt line 405 changed', 1)
  await holdDiffLoads()
  await searchResults(page).click()
  await expect.poll(waitingRequests).toBeGreaterThan(0)
  await waitForFrames()

  await release('refresh')
  // Its response comes after the released one.
  await page.evaluate(() => window.diffly.loadSessionState())
  await waitForFrames()
  await expectInMiddle(page, 'file-3.txt line 405 changed', 418, async () => {
    await releaseDiffLoads()
    await release('load')
  })
})

for (const [action, moveOn] of [
  ['clicks a file', () => page.locator('.directory-tree-host button[data-item-path="file-3.txt"]').click()],
  ['scrolls', () => page.locator('.directory-code-view-host').evaluate((host) => { host.scrollTop += 100 })],
] as const) test(`forgets a search result that waits for its file when the user ${action}`, async () => {
  await launchLongFiles(100, 12)
  await search(page, 'file-3.txt line 405 changed', 1)
  await holdDiffLoads()
  await searchResults(page).click()
  await expect.poll(waitingRequests).toBeGreaterThan(0)
  await waitForFrames()
  await moveOn()
  await waitForFrames()
  await expect.poll(async () => {
    await releaseDiffLoads()
    return (await topLine(page))?.file
  }).toBe('file-3.txt')
  await waitForFrames()
  // The search result is at line 405.
  expect(Number((await topLine(page))?.text?.match(/line (\d+)/)?.[1] ?? 0)).toBeLessThan(50)
})

for (const length of [500, 3000]) test(`shows the search results of two compared files with ${length} lines`, async () => {
  const lines = Array.from({ length }, (_, line) => `value ${line}.`)
  const changed = lines.map((line, index) => index % 100 === 50 ? `${line} new` : line)
  await writeFile(join(left, 'app.ts'), `${lines.join('\n')}\n`)
  await writeFile(join(right, 'app.ts'), `${'added\n'.repeat(12)}${changed.join('\n')}\n`)
  const highlighting = await holdHighlighting(page)
  await highlighting.hold()
  // The folder compare leaves its list of files behind.
  await compareFilesAfterFolders()
  await expect(page.locator('.pierre-diff-host [data-line]').first()).toBeVisible()

  const show = async (unified: boolean) => {
    for (const [line, end, count] of [[450, ' new', 1], [350, '', 2], [210, '', 2], [length - 2, '', 2]] as const) {
      const text = `value ${line}.${end}`
      await search(page, text, count)
      if (line === 350) {
        await searchResults(page).filter({ hasText: ':351' }).click()
        await expectInMiddle(page, text, 351)
      } else for (const number of count === 1 ? [line + 13] : [line + 1, line + 13]) {
        await searchResults(page).filter({ hasText: `:${number}` }).click()
        await expectInMiddle(page, text, unified ? undefined : number)
      }
    }
  }
  for (const height of [600, 1400]) {
    await setHeight(page, height)
    await show(false)
  }
  await expect(page.locator('.pierre-diff-host [data-line] [style]')).toHaveCount(0)
  await page.locator('.view-mode-button').click()
  await expect(page.locator('.pierre-diff-host code[data-unified]')).toBeVisible()
  await show(true)
})

for (const height of [600, 1400]) test(`reloads a folder compare at the same line in a view of ${height} pixels`, async () => {
  await launchLongFiles()
  await setHeight(page, height)
  const row = (name: string) => page.locator(`.directory-tree-host button[data-item-path="${name}"]`)
  const file = (name: string) => page.locator('diffs-container:not([data-diffly-placeholder])', { has: page.locator(`[data-diffly-entry-path="${name}"]`) })
  const closed = page.getByRole('button', { name: 'Expand file diff', exact: true })
  await row('file-1.txt').click()
  await expectFileStart(page, 'file-1.txt')
  await file('file-1.txt').getByRole('button', { name: 'Collapse file diff', exact: true }).click()
  await expect(closed).toHaveCount(1)
  await row('file-3.txt').click()
  await expectFileStart(page, 'file-3.txt')
  const line = await scrollInto(page, 4000)
  expect(line.file).toBe('file-3.txt')
  await reloadAndWait(page)
  await expectTopLine(page, line)

  // Other programs change every file on both sides, delete one above and add one above and one below.
  for (const [side, before, after] of [[left, 'line', 'left outside'], [right, 'line', 'right outside']] as const) {
    await rm(join(side, 'file-0.txt'))
    for (const name of ['aaa.txt', 'zzz.txt']) await writeFile(join(side, name), `${after}\n`)
    for (const index of [1, 2, 3, 4]) {
      const path = join(side, `file-${index}.txt`)
      await writeFile(path, (await readFile(path, 'utf8')).replaceAll(before, after))
    }
  }
  await reloadAndWait(page)
  await expectTopLine(page, { ...line, text: line.text!.replace('line', 'left outside').replace(' changed', '') })
  await expect(row('aaa.txt')).toHaveCount(1)
  await expect(row('zzz.txt')).toHaveCount(1)
  await expect(row('file-0.txt')).toHaveCount(0)
  for (const name of ['aaa.txt', 'file-1.txt', 'file-2.txt', 'file-3.txt', 'file-4.txt', 'zzz.txt']) {
    await row(name).click()
    if (name === 'file-1.txt') {
      await expect(closed).toHaveCount(1)
      await closed.click()
    }
    for (const text of ['left outside', 'right outside']) await expect(file(name).getByText(text).first()).toBeAttached()
    await expect(file(name).getByText(' line ')).toHaveCount(0)
  }

  // The next file of the list takes the place of one that is gone.
  await row('file-2.txt').click()
  await expect.poll(async () => (await topLine(page))?.text).toBe('file-2.txt left outside 0')
  expect((await scrollInto(page, 2000)).file).toBe('file-2.txt')
  for (const side of [left, right]) await rm(join(side, 'file-2.txt'))
  await reloadAndWait(page)
  await expect.poll(async () => (await topLine(page))?.text).toBe('file-3.txt left outside 0')
  await expect(row('file-3.txt')).toHaveAttribute('aria-selected', 'true')
})

test('shows the diff of a selected file although the page has not moved it into the view yet', async () => {
  await launchLongFiles()
  await setHeight(page, 1400)
  const row = (name: string) => page.locator(`.directory-tree-host button[data-item-path="${name}"]`)
  await row('file-3.txt').click()
  await expectFileStart(page, 'file-3.txt')
  // On a slow computer the library does this one step after it has jumped to a file.
  const files = page.locator('.directory-code-view-host diffs-container').first().locator('..')
  await files.evaluate((element) => { element.style.translate = '0 2000px' })
  await row('file-4.txt').click()
  const file = page.locator('diffs-container:not([data-diffly-placeholder])', { has: page.locator('[data-diffly-entry-path="file-4.txt"]') })
  await expect(file.getByText('file-4.txt line 3', { exact: true }).first()).toBeAttached()
})

test('goes on with the next file when the only change of one was copied', async () => {
  await launchLongFiles(500)
  // Low enough that the short files can reach the top of the view.
  await setHeight(page, 600)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const row = (name: string) => page.locator(`.directory-tree-host button[data-item-path="${name}"]`)
  await row('file-2.txt').click()
  await expect.poll(async () => (await topLine(page))?.file).toBe('file-2.txt')
  await clickChange(page, 'Copy left → right', 'file-2.txt')
  await page.getByRole('button', { name: 'Confirm', exact: true }).evaluate((button) => (button as HTMLElement).click())
  await expect(row('file-2.txt')).toHaveCount(0)
  await expect.poll(async () => (await topLine(page))?.file).toBe('file-3.txt')
  await expect(row('file-3.txt')).toHaveAttribute('aria-selected', 'true')
})

test('keeps the list while a compared folder is missing', async () => {
  await launchLongFiles()
  await page.locator('.directory-tree-host button[data-item-path="file-3.txt"]').click()
  await expectFileStart(page, 'file-3.txt')
  const line = await scrollInto(page, 4000)
  await rename(right, `${right}-away`)
  await reloadAndWait(page)
  await expect(page.locator('.error-banner')).toContainText('ENOENT')
  expect((await topLine(page))?.text).toBe(line.text)
  await rename(`${right}-away`, right)
  await reloadAndWait(page)
  await expect(page.locator('.error-banner')).toHaveCount(0)
  await expectTopLine(page, line)
})

for (const outcome of ['ends', 'fails'] as const) test(`stays on the start page when Back is pressed before a reload ${outcome}`, async () => {
  await holdRequests('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await expect.poll(waitingRequests).toBe(1)
  await page.getByRole('button', { name: 'Back', exact: true }).press('Enter')
  await expect(page.locator('.setup-compare-button')).toBeVisible()
  if (outcome === 'fails') await rename(right, `${right}-away`)
  await releaseRequests()
  // Its response comes after the released one.
  await page.evaluate(() => window.diffly.loadSessionState())
  await waitForFrames()
  await expect(page.locator('.setup-compare-button')).toBeVisible()
  await expect(page.locator('.error-banner')).toHaveCount(0)
})

test('switches the sides with open files from the top, and asks about unsaved text before', async () => {
  await launchLongFiles()
  const swap = page.getByRole('button', { name: 'Switch left and right sides', exact: true })
  await page.locator('.directory-tree-host button[data-item-path="file-3.txt"]').click()
  await expectFileStart(page, 'file-3.txt')
  await scrollInto(page, 2000)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByRole('region', { name: /Editing/ }).locator('[contenteditable="true"]').first().click()
  await page.keyboard.type('unsaved ')
  await swap.click()
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard All', exact: true }).click()
  await expect(page.getByRole('region', { name: /Editing/ })).not.toContainText('unsaved ')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  // The changed lines are on the left now.
  await expect.poll(() => page.locator('.directory-code-view-host').evaluate((host) => [...host.querySelectorAll('diffs-container')]
    .some((file) => file.shadowRoot?.querySelector('[data-deletions]')?.textContent?.includes('changed')))).toBe(true)
  await expectFileStart(page, 'file-3.txt')
})

for (const length of [500, 3000]) test(`reloads two compared files with ${length} lines at the same place`, async () => {
  const content = (side: string) => Array.from({ length }, (_, line) => `value ${line} ${line % 10 === 5 ? side : ''}.\n`).join('')
  await writeFile(join(left, 'app.ts'), content('left'))
  await writeFile(join(right, 'app.ts'), content('right'))
  await compareFilesAfterFolders()
  const host = page.locator('.pierre-diff-host')
  await expect(host.locator('[data-line]').first()).toBeVisible()
  const texts = () => host.evaluate((host) => {
    const view = host.getBoundingClientRect()
    return [...host.querySelector('diffs-container')!.shadowRoot!.querySelectorAll('[data-line]')].filter((line) => {
      const box = line.getBoundingClientRect()
      return box.top > view.top + 40 && box.bottom < view.bottom
    }).map((line) => line.textContent!.trim())
  })
  for (const height of [600, 1400]) {
    await setHeight(page, height)
    await host.evaluate((host) => { host.scrollTop = 3000 })
    await expect.poll(async () => (await texts()).join()).toContain('right')
    const before = await texts()
    const scrollTop = await host.evaluate((host) => host.scrollTop)
    const name = `outside${height}`
    await writeFile(join(left, 'app.ts'), content(`${name}left`))
    await writeFile(join(right, 'app.ts'), content(`${name}right`))
    await reloadAndWait(page)
    const expected = before.map((text) => text.replace(/\S*(left|right)/, `${name}$1`))
    await expect.poll(texts).toEqual(expected)
    await waitForFrames()
    expect(await texts()).toEqual(expected)
    expect(Math.abs(await host.evaluate((host) => host.scrollTop) - scrollTop)).toBeLessThan(2)
  }
})

test('copies a change between two files after a reload', async () => {
  await compareFilesAfterFolders()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const copy = page.getByRole('button', { name: 'Copy left → right', exact: true }).first()
  await expect(copy).toBeVisible()
  await reloadAndWait(page)
  await copy.click()
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect.poll(async () => await readFile(join(right, 'app.ts'), 'utf8') === await readFile(join(left, 'app.ts'), 'utf8')).toBe(true)
})

test('searches again after a reload', async () => {
  await search(page, 'message', 2)
  await writeFile(join(right, 'app.ts'), 'export const message = "new"\n// message outside\n')
  await reloadAndWait(page)
  await expect(searchResults(page)).toHaveCount(3)
})

test('drops the preview of Replace All on reload', async () => {
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await search(page, 'message', 2)
  await panel.getByRole('button', { name: 'Replace…' }).click()
  await panel.getByPlaceholder('Replace with').fill('text')
  await panel.getByRole('button', { name: 'Preview', exact: true }).click()
  const replace = panel.getByRole('button', { name: /^Replace in \d+ files$/ })
  await expect(replace).toBeVisible()

  await holdRequests('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await expect.poll(waitingRequests).toBe(1)
  // The loading screen lies above the button.
  await expect.poll(() => replace.evaluate((button) => {
    const { left, top, width, height } = button.getBoundingClientRect()
    return Boolean(document.elementFromPoint(left + width / 2, top + height / 2)?.closest('.compare-loading-overlay'))
  })).toBe(true)
  await releaseRequests()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect(replace).toHaveCount(0)
  await expect(searchResults(page)).toHaveCount(2)
})

test('opens the new text in the editor after a reload, also when the notice about the change is late', async () => {
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  const editor = page.getByRole('region', { name: /Editing/ })
  await edit.click()
  await expect(editor).toContainText('"new"')
  await edit.click()
  await app.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]!.webContents
    const send = contents.send.bind(contents)
    contents.send = (channel, ...args) => { if (channel !== 'diffly:documents:externalChange') send(channel, ...args) }
  })
  await writeFile(join(right, 'app.ts'), 'export const message = "outside"\n')
  await reloadAndWait(page)
  await edit.click()
  await expect(editor).toContainText('"outside"')
  await expect(editor).not.toContainText('"new"')
})

test('jumps from the comments panel to the moved line after a reload', async () => {
  await launchLongFiles(100)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  await page.locator('.directory-tree-host button[data-item-path="file-1.txt"]').click()
  const threads = page.getByRole('region', { name: 'Review threads' })
  await threads.getByRole('spinbutton').fill('306')
  await threads.getByPlaceholder('Add a multiline review comment…').fill('Look here')
  await threads.getByRole('button', { name: 'Start thread' }).click()
  await expect(threads.getByText('New line 306')).toBeVisible()
  const path = join(right, 'file-1.txt')
  await writeFile(path, `${'outside\n'.repeat(20)}${await readFile(path, 'utf8')}`)
  await reloadAndWait(page)
  await threads.getByRole('button', { name: /New line 326/ }).click()
  // The comment below the line belongs to its height.
  await expect.poll(() => distanceFromMiddle(page, 'file-1.txt line 305 changed', 326)).toBeLessThan(0.5)
})

test('shows no old files in the tree when a folder has taken the name of a file', async () => {
  await rm(join(right, 'app.ts'))
  await mkdir(join(right, 'app.ts'))
  await writeFile(join(right, 'app.ts', 'inside.txt'), 'inside\n')
  await writeFile(join(right, 'other.txt'), 'other\n')
  const rows = page.locator('.directory-tree-host button[data-item-path]')
  await expect(rows).toHaveCount(1)
  await reloadAndWait(page)
  await expect(rows).toHaveCount(0)

  await rm(join(left, 'app.ts'))
  await reloadAndWait(page)
  await expect(page.locator('.directory-tree-host button[data-item-path="other.txt"]')).toHaveCount(1)
})

for (const comparison of ['folder', 'file'] as const) {
  const reload = { called: () => expect.poll(waitingRequests).toBe(1), release: () => releaseRequests() }
  const open = async () => {
    if (comparison === 'file') await compareFilesAfterFolders()
    await expect(page.locator('.directory-code-view-host, .pierre-diff-host').locator('[data-line]').first()).toBeVisible()
  }

  test(`writes nothing with Enter on Replace All while a ${comparison} compare reloads`, async () => {
    await open()
    const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
    await search(page, 'message', 2)
    await panel.getByRole('button', { name: 'Replace…' }).click()
    await panel.getByPlaceholder('Replace with').fill('text')
    await panel.getByRole('button', { name: 'Preview', exact: true }).click()
    await holdRequests('diffly:createDiffSession')
    await expectNoWriteWhileReloading(app, panel.getByRole('button', { name: /^Replace in \d+ files$/ }), reload)
    expect(await readFile(join(right, 'app.ts'), 'utf8')).toContain('message')
  })

  test(`writes nothing with Enter on Confirm while a ${comparison} compare reloads`, async () => {
    await writeFile(join(left, 'app.ts'), `old one\n${'same\n'.repeat(20)}old two\n`)
    await writeFile(join(right, 'app.ts'), `new one\n${'same\n'.repeat(20)}new two\n`)
    await reloadAndWait(page)
    await open()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    const changes = page.locator('.diffly-hunk-actions')
    await changes.last().getByRole('button', { name: 'Copy left → right', exact: true }).click()
    await changes.last().getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(changes).toHaveCount(1)
    const copied = await readFile(join(right, 'app.ts'), 'utf8')
    expect(copied).toContain('old two')

    await changes.getByRole('button', { name: 'Copy left → right', exact: true }).click()
    await holdRequests('diffly:createDiffSession')
    await expectNoWriteWhileReloading(app, changes.getByRole('button', { name: 'Confirm', exact: true }), reload)
    expect(await readFile(join(right, 'app.ts'), 'utf8')).toBe(copied)
  })
}

test('writes nothing with Enter on Undo while the comparison reloads', async () => {
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.locator('.diffly-hunk-actions').getByRole('button', { name: 'Copy left → right', exact: true }).click()
  await page.locator('.diffly-hunk-actions').getByRole('button', { name: 'Confirm', exact: true }).click()
  const undo = page.getByRole('button', { name: 'Undo last change', exact: true })
  await expect(undo).toBeEnabled()
  await holdRequests('diffly:createDiffSession')
  await expectNoWriteWhileReloading(app, undo, { called: () => expect.poll(waitingRequests).toBe(1), release: () => releaseRequests() })
  expect(await readFile(join(right, 'app.ts'), 'utf8')).toContain('"old"')
})

test('takes no text in the editor of two compared files until a reload has brought the new one', async () => {
  await compareFilesAfterFolders()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.getByRole('region', { name: /Editing/ }).locator('[contenteditable="true"]').first()
  await text.click()
  await writeFile(join(right, 'app.ts'), 'export const message = "outside"\n')
  await holdRequests('diffly:documents:open')
  await page.keyboard.press('F5')
  await expect.poll(waitingRequests).toBe(1)
  await waitForFrames()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(1)
  await page.keyboard.insertText('typed too late')
  await releaseRequests()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect(text).toContainText('"outside"')
  await expect(text).not.toContainText('typed too late')
  await text.click()
  await page.keyboard.type('typed after ')
  await expect(text).toContainText('typed after')
})

test('goes back to the search field after a reload', async () => {
  await search(page, 'message', 2)
  const field = page.getByPlaceholder('Search comparison')
  await field.focus()
  await reloadAndWait(page)
  await expect(field).toBeFocused()
})

/** Compares folders with files that are much longer than the view. */
async function launchLongFiles(linesPerChange = 10, addedLines = 0) {
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  await Promise.all(Array.from({ length: 5 }, async (_, file) => {
    const name = `file-${file}.txt`
    const lines = Array.from({ length: 500 }, (_, line) => `${name} line ${line}`)
    await writeFile(join(left, name), `${lines.join('\n')}\n`)
    await writeFile(join(right, name), `${'added\n'.repeat(addedLines)}${lines.map((line, index) => index % linesPerChange === 5 ? `${line} changed` : line).join('\n')}\n`)
  }))
  await launchWorkspace()
}

/** Everything that would survive a crash of the app. */
async function savedReviews() {
  const folder = join(root, 'user-data', 'reviews')
  return (await Promise.all((await readdir(folder)).map(name => readFile(join(folder, name), 'utf8').catch(() => '')))).join()
}

/** Goes back from the folder comparison and picks both versions of app.ts. */
async function compareFilesAfterFolders() {
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  for (const side of ['Left', 'Right']) {
    await page.getByRole('listbox', { name: new RegExp(`^${side} folder entries`) }).getByRole('button', { name: /app.ts/ }).click()
  }
  await page.getByRole('button', { name: 'Compare', exact: true }).click()
}

/** Reloads the page without the folder comparison and compares both versions of app.ts. */
async function openFileComparison(onStartScreen = async () => {}) {
  const pane = (folder: string) => ({
    currentPath: folder, history: [folder], historyIndex: 0,
    selectedTargetPath: join(folder, 'app.ts'), selectedTargetKind: 'file' as const,
  })
  await app.evaluate(async ({ ipcMain }, panes) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const save = handlers.get('diffly:saveSessionState')!
    // The app saves its own session a little later and would replace this one.
    handlers.set('diffly:saveSessionState', () => undefined)
    await save(null, { session: { mode: 'file', setupMode: 'local', ignoreWhitespace: false, ignoreCase: false, ...panes } })
  }, { leftPane: pane(left), rightPane: pane(right) })
  await page.evaluate(() => { location.search = '' })
  await onStartScreen()
  await page.locator('.setup-launcher').getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(page.locator('.pierre-diff-host [data-line]').first()).toBeVisible()
}

/** Counts the loads of buttons and comments, and can hold back their responses. */
async function recordReviewLoads() {
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const loads = { listHunks: 0, listThreads: 0, hold: null as string | null, waiting: [] as Array<(failed: boolean) => void> }
    Object.assign(globalThis, { reviewLoads: loads })
    for (const name of ['listHunks', 'listThreads'] as const) {
      const handler = handlers.get(`diffly:review:${name}`)!
      handlers.set(`diffly:review:${name}`, async (event, payload) => {
        loads[name] += 1
        const held = loads.hold === name
        const result = await handler(event, payload)
        if (held && await new Promise<boolean>((release) => loads.waiting.push(release))) throw new Error('Load failed')
        return result
      })
    }
  })
}
async function reviewLoadCount(name: 'listHunks' | 'listThreads') {
  return app.evaluate((_, name) =>
    (globalThis as unknown as { reviewLoads: Record<string, number> }).reviewLoads[name], name)
}

async function holdReviewLoads(name: 'listHunks' | 'listThreads' | null) {
  await app.evaluate((_, name) => {
    (globalThis as unknown as { reviewLoads: { hold: string | null } }).reviewLoads.hold = name
  }, name)
}

/** Waits for this many held responses, releases all and waits until the page has shown them. */
async function releaseReviewLoads(count: number, failed = false) {
  const waiting = () => app.evaluate(() =>
    (globalThis as unknown as { reviewLoads: { waiting: unknown[] } }).reviewLoads.waiting.length)
  await expect.poll(waiting).toBeGreaterThanOrEqual(count)
  await app.evaluate((_, failed) => {
    const { reviewLoads } = globalThis as unknown as { reviewLoads: { waiting: Array<(failed: boolean) => void> } }
    reviewLoads.waiting.splice(0).forEach((release) => release(failed))
  }, failed)
  // Its response comes after the released ones.
  await page.evaluate(() => window.diffly.loadSessionState())
  await waitForFrames()
}

async function waitForFrames() {
  await page.evaluate(async () => {
    for (let frame = 0; frame < 3; frame += 1) await new Promise(requestAnimationFrame)
  })
}

/** Keeps every request for a diff waiting until `releaseDiffLoads`. */
const holdDiffLoads = () => holdRequests('diffly:openDiffEntry', 'diffly:openCompareItem')
const releaseDiffLoads = () => releaseRequests()

async function holdRequests(...channels: string[]) {
  await app.evaluate(({ ipcMain }, channels) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    let waiting: Array<{ request: string; release: () => void }> = []
    Object.assign(globalThis, {
      releaseRequests: (text: string) => {
        const released = waiting.filter(({ request }) => request.includes(text))
        waiting = waiting.filter((item) => !released.includes(item))
        released.forEach(({ release }) => release())
      },
      waitingRequests: () => waiting.length,
    })
    for (const channel of channels) {
      const handler = handlers.get(channel)!
      handlers.set(channel, async (event, payload) => {
        await new Promise<void>((release) => waiting.push({ request: JSON.stringify(payload) ?? '', release }))
        return handler(event, payload)
      })
    }
  }, channels)
}

/** Only the ones with this text, for example the name of a file. */
function releaseRequests(text = '') {
  return app.evaluate((_, text) => (globalThis as unknown as { releaseRequests(text: string): void }).releaseRequests(text), text)
}

function waitingRequests() {
  return app.evaluate(() => (globalThis as unknown as { waitingRequests(): number }).waitingRequests())
}

async function storedDraftCount() {
  try {
    const manifest = await readFile(join(root, 'user-data', 'drafts', 'manifest.json'), 'utf8')
    return (JSON.parse(manifest) as { drafts?: unknown[] }).drafts?.length ?? 0
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

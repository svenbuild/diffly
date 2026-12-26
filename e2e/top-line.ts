import { expect, type ElectronApplication, type Page } from '@playwright/test'

/** The first line below the header of its file in a folder or Git compare, and where it is. */
export function topLine(page: Page) {
  return page.evaluate(() => {
    const host = document.querySelector('.directory-code-view-host')
    if (!host) return null
    const start = host.getBoundingClientRect().top + 28
    for (const container of host.querySelectorAll('diffs-container')) {
      if (container.hasAttribute('data-diffly-placeholder')) continue
      for (const line of container.shadowRoot?.querySelectorAll('[data-line]') ?? []) {
        const { top } = line.getBoundingClientRect()
        if (top < start) continue
        const file = container.querySelector<HTMLElement>('button[data-diffly-entry-path]')?.dataset.difflyEntryPath
        return { file, text: line.textContent?.trim(), top: top - start }
      }
    }
    return null
  })
}

type TopLine = NonNullable<Awaited<ReturnType<typeof topLine>>>

/** Its first line can be hidden by a fraction of a pixel. */
export const expectFileStart = (page: Page, name: string) =>
  expect.poll(async () => (await topLine(page))?.text).toMatch(new RegExp(`^${name} line [0-2]$`))

/** Scrolls down inside of the selected file and waits until the view has drawn that place. */
export async function scrollInto(page: Page, pixels: number): Promise<TopLine> {
  // A jump to a selected file that is still on its way would replace the scroll. Only a real wheel ends it.
  const before = await lineAtRest(page)
  await page.locator('.directory-code-view-host').evaluate((host, pixels) => { host.scrollTop += pixels }, pixels)
  return lineAtRest(page, before)
}

/** The top line once the view does not move any more, and no longer at `before`. */
export async function lineAtRest(page: Page, before?: TopLine): Promise<TopLine> {
  let line: TopLine | null = null
  await expect.poll(async () => {
    await waitForFrames(page)
    line = await topLine(page)
    await waitForFrames(page)
    const next = await topLine(page)
    return line !== null && line.text !== before?.text && line.text === next?.text && line.top === next?.top
  }).toBe(true)
  return line!
}

/** Scroll positions are rounded to device pixels, so the same place can differ by a fraction. */
export async function expectTopLine(page: Page, expected: TopLine) {
  const samePlace = {
    ...expected,
    top: { asymmetricMatch: (top: number) => Math.abs(top - expected.top) < 1.5 },
  }
  await expect.poll(() => topLine(page)).toEqual(samePlace)
  // It has to stay there when more files are drawn.
  await waitForFrames(page)
  await expect.poll(() => topLine(page)).toEqual(samePlace)
}

/** Types a new first line in the open editor and saves it. */
export async function saveLineAbove(page: Page) {
  const editor = page.getByRole('region', { name: /Editing/ })
  // Without a click: its late selection change could move the caret back.
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home')
  await page.keyboard.type('saved above\n')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
}

type HeldRefresh = Awaited<ReturnType<typeof holdRefresh>>

/** Holds back each refresh of the comparison, and the diffs that are loaded after a released one. */
export async function holdRefresh(app: ElectronApplication) {
  type Held = { held: { refresh: Array<() => void>; load: Array<() => void>; holdLoads: boolean } }
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const held: Held['held'] = { refresh: [], load: [], holdLoads: false }
    Object.assign(globalThis, { held })
    const refresh = handlers.get('diffly:refreshDiffSession')!
    handlers.set('diffly:refreshDiffSession', async (event, payload) => {
      const result = await refresh(event, payload)
      await new Promise<void>((release) => held.refresh.push(release))
      return result
    })
    const load = handlers.get('diffly:openDiffEntry')!
    handlers.set('diffly:openDiffEntry', async (event, payload) => {
      if (held.holdLoads) await new Promise<void>((release) => held.load.push(release))
      return load(event, payload)
    })
  })
  return {
    waiting: () => app.evaluate(() => (globalThis as unknown as Held).held.refresh.length),
    release: (name: 'refresh' | 'load') => app.evaluate((_, name) => {
      const { held } = globalThis as unknown as Held
      held.holdLoads = name === 'refresh'
      held[name].splice(0).forEach((release) => release())
    }, name),
  }
}

/** Saves a line above the expected one and leaves Edit while the refresh is held back. */
export async function leaveEditWithoutRefresh(app: ElectronApplication, page: Page, expected: TopLine, highlighting?: Highlighting): Promise<HeldRefresh> {
  const refresh = await holdRefresh(app)
  await saveLineAbove(page)
  await expect.poll(refresh.waiting).toBe(1)
  await highlighting?.hold()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expectTopLine(page, expected)
  return refresh
}

/** The same, and lets the refresh end afterwards. */
export async function leaveEditBeforeRefresh(app: ElectronApplication, page: Page, expected: TopLine, comparison: 'git' | 'folder', highlighting?: Highlighting) {
  const { release } = await leaveEditWithoutRefresh(app, page, expected, highlighting)

  if (highlighting) await expect.poll(highlighting.waiting).toBeGreaterThan(0)
  const numberBefore = await rightNumber(page, expected)
  await release('refresh')
  if (comparison === 'git') {
    // The refresh of a Git compare brings the new diff along.
    await expect.poll(() => rightNumber(page, expected)).toBe(numberBefore! + 1)
  } else {
    // A folder compare shows a placeholder until the diff has loaded once more.
    await expect.poll(() => rightNumber(page, expected)).toBe(null)
    await release('load')
    await expect.poll(() => rightNumber(page, expected)).not.toBe(null)
  }
  await expectTopLine(page, expected)
}

type Highlighting = Awaited<ReturnType<typeof holdHighlighting>>

/** Reloads the page so that the highlighted diffs of the workers wait while `hold` is on. */
export async function holdHighlighting(page: Page) {
  type State = { highlighting: { hold: boolean; waiting: Array<() => void> } }
  await page.addInitScript(() => {
    const state = { hold: false, waiting: [] as Array<() => void> }
    Object.assign(window, { highlighting: state })
    // Two workers on every machine, as on a small one.
    Object.defineProperty(navigator, 'hardwareConcurrency', { value: 1 })
    const add = Worker.prototype.addEventListener
    Worker.prototype.addEventListener = function (this: Worker, type: string, listener: (event: Event) => void) {
      add.call(this, type, (event: Event) => {
        const answer = (event as MessageEvent<{ requestType?: string } | undefined>).data
        if (state.hold && answer?.requestType === 'diff') state.waiting.push(() => listener.call(this, event))
        else listener.call(this, event)
      })
    } as typeof add
  })
  await page.reload()
  await page.waitForFunction(() => {
    const state = (window as unknown as { __difflyE2E?: { getState(): { screen: string; loading: boolean; directoryEntries: number } } }).__difflyE2E?.getState()
    return state?.screen === 'compare' && !state.loading && state.directoryEntries > 0
  })
  return {
    hold: () => page.evaluate(() => { (window as unknown as State).highlighting.hold = true }),
    waiting: () => page.evaluate(() => (window as unknown as State).highlighting.waiting.length),
    releaseFirst: async () => {
      await page.evaluate(() => (window as unknown as State).highlighting.waiting.shift()!())
      await waitForFrames(page)
    },
    releaseAll: async () => {
      await page.evaluate(() => {
        const { highlighting } = window as unknown as State
        highlighting.hold = false
        highlighting.waiting.splice(0).forEach((release) => release())
      })
      await waitForFrames(page)
    },
  }
}

/** The number of the line on the right side, or null while its file is a placeholder or it is not drawn. */
export function rightNumber(page: Page, { file, text }: TopLine) {
  return page.evaluate(({ file, text }) => {
    for (const container of document.querySelectorAll('.directory-code-view-host diffs-container')) {
      if (container.querySelector<HTMLElement>('button[data-diffly-entry-path]')?.dataset.difflyEntryPath !== file) continue
      if (container.hasAttribute('data-diffly-placeholder')) return null
      const rows = [...container.shadowRoot?.querySelectorAll<HTMLElement>('[data-line]') ?? []]
      const row = rows.filter((row) => row.textContent?.trim().startsWith(text!)).at(-1)
      return row ? Number(row.dataset.line) : null
    }
    return null
  }, { file, text })
}

/**
 * Clicks a button of a change that is in the view, without the scroll that a normal click can cause.
 * Returns the number of the change in its file.
 */
export async function clickChange(page: Page, name: string, file?: string) {
  let change = 0
  await expect.poll(async () => change = await page.locator('.directory-code-view-host').evaluate((host, [name, file]) => {
    const { top, bottom } = host.getBoundingClientRect()
    // The lowest one, because the lines around a change can go away with it.
    const button = [...host.querySelectorAll('button')].reverse().find((button) => {
      const box = button.getBoundingClientRect()
      const path = button.closest('diffs-container')?.querySelector<HTMLElement>('button[data-diffly-entry-path]')?.dataset.difflyEntryPath
      return button.textContent === name && (!file || path === file) && box.top > top + 100 && box.bottom < bottom
    })
    // The click can replace the button.
    const label = button?.closest('[role="group"]')?.getAttribute('aria-label')
    button?.click()
    return Number(label?.match(/^Change (\d+)/)?.[1] ?? 0)
  }, [name, file])).toBeGreaterThan(0)
  return change
}

export async function waitForFrames(page: Page) {
  await page.evaluate(async () => {
    for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame)
  })
}

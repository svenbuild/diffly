import { execFile } from 'node:child_process'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'

// The macOS machines of the CI only have a virtual graphics card, which slows every start and redraw down.
const noGpu = process.env.DIFFLY_E2E_NO_GPU === '1'

export const electronArgs = noGpu ? ['.', '--disable-gpu'] : ['.']

/** Ends the app like a crash, and waits until it can be started again with the same user data. */
export async function crashApp(app: ElectronApplication, userData: string) {
  const child = app.process()
  if (child.exitCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  if (process.platform === 'win32') {
    await promisify(execFile)('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true })
  } else {
    child.kill('SIGKILL')
  }
  await exited
  if (process.platform !== 'win32') return
  // A dying process still holds this file, and a new app quits as long as it does.
  await expect.poll(() => rm(join(userData, 'lockfile'), { force: true }).then(() => 'free', String), { timeout: 15_000 }).toBe('free')
}

/** Reloads the comparison, by default with F5, and waits until it is there again. */
export async function reloadAndWait(page: Page, reload: () => Promise<unknown> = () => page.keyboard.press('F5')) {
  // Watched in the page, because the loading screen of a small repository is gone at once.
  await page.evaluate(() => {
    const state = window as unknown as { loadingShown: boolean }
    state.loadingShown = false
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.compare-loading-overlay')) return
      state.loadingShown = true
      observer.disconnect()
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
  await reload()
  await page.waitForFunction(() => (window as unknown as { loadingShown: boolean }).loadingShown)
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
}

/** The window of a test machine can be smaller or larger. */
export async function setHeight(page: Page, height: number) {
  const devtools = await page.context().newCDPSession(page)
  await devtools.send('Emulation.setDeviceMetricsOverride', { width: 1280, height, deviceScaleFactor: 0, mobile: false })
}

export async function openCommentForm(lineNumber: Locator) {
  const page = lineNumber.page()
  // The gutter button only appears on pointermove and is replaced while review mode re-renders the diff,
  // so hover and click again until the comment form opens.
  const commentButton = page.locator('[data-utility-button]').first()
  const commentInput = page.getByRole('textbox', { name: 'Comment', exact: true })
  await expect(async () => {
    await page.mouse.move(0, 0)
    await lineNumber.hover({ timeout: 2000 })
    await commentButton.click({ timeout: 2000 })
    await expect(commentInput).toBeVisible({ timeout: 1000 })
  }).toPass()
  return commentInput
}

/** Presses Enter on a button while a reload is held back, and checks that nothing was written. */
export async function expectNoWriteWhileReloading(app: ElectronApplication, button: Locator, reload: { called(): Promise<unknown>; release(): Promise<unknown> }) {
  const page = button.page()
  await app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers
    const writes: string[] = []
    Object.assign(globalThis, { writes })
    for (const [name, handler] of handlers) {
      if (!/replaceAll|applyPartialChange|undo/i.test(name)) continue
      handlers.set(name, (...args) => { writes.push(name); return handler(...args) })
    }
  })
  await button.focus()
  await expect(button).toBeFocused()
  await page.keyboard.press('F5')
  await reload.called()
  await page.keyboard.press('Enter')
  // Its response comes after the one of a write.
  await page.evaluate(() => window.diffly.loadSessionState())
  await reload.release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  expect(await app.evaluate(() => (globalThis as unknown as { writes: string[] }).writes)).toEqual([])
}

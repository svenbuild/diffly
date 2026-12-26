import { expect, type Page } from '@playwright/test'

// The macOS machines of the CI only have a virtual graphics card, which slows every start and redraw down.
const noGpu = process.env.DIFFLY_E2E_NO_GPU === '1'

export const electronArgs = noGpu ? ['.', '--disable-gpu'] : ['.']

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

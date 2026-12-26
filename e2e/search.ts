import { expect, type Page } from '@playwright/test'

/** Types into the search panel and waits for the results. */
export async function search(page: Page, text: string, count: number) {
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  if (!await panel.isVisible()) await page.getByRole('button', { name: 'Search', exact: true }).click()
  await panel.getByPlaceholder('Search comparison').fill(text)
  await expect(panel.getByText(`${count} results`, { exact: true })).toBeVisible()
  await expect(searchResults(page).first()).toContainText(text)
}

export const searchResults = (page: Page) => page.locator('.workspace-search-results button')

/** The distance of a line from the middle of the view in view heights. At the end of the view it only has to be visible. */
export function distanceFromMiddle(page: Page, text: string, number?: number) {
  return page.evaluate(([text, number]) => {
    const host = document.querySelector('.directory-code-view-host, .pierre-diff-host')
    if (!host) return Infinity
    const view = host.getBoundingClientRect()
    for (const container of host.querySelectorAll('diffs-container:not([data-diffly-placeholder])')) {
      for (const line of container.shadowRoot?.querySelectorAll<HTMLElement>('[data-line]') ?? []) {
        if (line.textContent?.trim() !== text || (number && line.dataset.line !== String(number))) continue
        const { top, bottom } = line.getBoundingClientRect()
        const atEnd = host.scrollHeight - host.clientHeight - host.scrollTop < 2
        if (atEnd && top > view.top && bottom < view.bottom) return 0
        return Math.abs((top + bottom) / 2 - (view.top + view.bottom) / 2) / view.height
      }
    }
    return Infinity
  }, [text, number] as const)
}

/** Waits until a line is in the middle of the view, and checks that it stays there. */
export async function expectInMiddle(page: Page, text: string, number?: number, whileWaiting?: () => Promise<unknown>) {
  for (let check = 0; check < 2; check += 1) {
    await expect.poll(async () => {
      await whileWaiting?.()
      return distanceFromMiddle(page, text, number)
    }, `${text} (${number})`).toBeLessThan(0.1)
    await page.evaluate(async () => {
      for (let frame = 0; frame < 10; frame += 1) await new Promise(requestAnimationFrame)
    })
  }
}

import { expect, type Page } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { openCommentForm, reloadAndWait } from './app'
import { waitForFrames } from './top-line'

/** Line 10 is changed, and equal lines are added from line 21 on. */
export function commentedVersions() {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)
  const added = Array.from({ length: 12 }, () => 'equal')
  const text = (all: string[]) => all.map((line) => `${line}\n`).join('')
  return { before: text(lines), after: text([...lines, ...added]).replace('line 10\n', 'changed 10\n') }
}

/** The text of the line that the comment, or its box, is below. */
export function lineAbove(page: Page, selector = '.diffly-comment-composer') {
  return page.locator(selector).last().evaluate((box) => {
    const { left, top } = box.getBoundingClientRect()
    // While the box is drawn again, it is not in the page for a moment.
    const rows = [...box.closest('diffs-container')?.shadowRoot?.querySelectorAll('[data-line]') ?? []]
      .map((row) => ({ row, area: row.getBoundingClientRect() }))
      .filter(({ area }) => area.left <= left + 1 && area.right > left && area.bottom <= top + 1)
    return rows.sort((a, b) => b.area.bottom - a.area.bottom)[0]?.row.textContent
  })
}

/** Sends comments beside lines of `after` while the file on the disk is another one. */
export async function expectCommentsAtSeenLines(page: Page, path: string, after: string) {
  const input = page.getByRole('textbox', { name: 'Comment', exact: true })
  const thread = page.getByRole('region', { name: 'Review thread', exact: true })
  const send = () => page.getByRole('button', { name: 'Save comment', exact: true }).click()
  const type = async (line: number, text: string) => {
    const number = page.locator(`[data-column-number="${line}"]`).last()
    // The comment button stays at the selected line.
    await number.click()
    await (await openCommentForm(number)).fill(text)
  }

  await type(26, 'one of the equal lines')
  await send()
  await expect(thread.getByText('one of the equal lines')).toBeVisible()

  await type(10, 'moved')
  const moved = 'top\n'.repeat(12) + after
  await writeFile(path, moved)
  await send()
  await expect(thread.getByText('moved')).toBeVisible()
  await reloadAndWait(page)
  await expect(thread).toHaveCount(1)
  await expect.poll(() => lineAbove(page, '.diffly-review-thread')).toContain('changed 10')

  await type(22, 'gone')
  await writeFile(path, moved.replace('changed 10\n', ''))
  await send()
  await expect.poll(() => input.evaluate((box: HTMLTextAreaElement) => box.validationMessage))
    .toBe('The file has changed since it was loaded: press F5, check the line of this comment and send it again.')
  await expect(input).toHaveValue('gone')
  await reloadAndWait(page)
  await expect(page.locator('.diffly-comment-moved')).toContainText('It was for line 22: “changed 10”')
  await expect(input).toHaveValue('gone')
  // The box is drawn again at its new line, and a click on the old one would be lost.
  await expect.poll(() => lineAbove(page)).toMatch(/^line (9|11)$/)
  await waitForFrames(page)
  await send()
  await expect.poll(async () => await thread.getByText('gone').isVisible() ? 'sent' : input.evaluate((box: HTMLTextAreaElement) => box.validationMessage, null, { timeout: 500 }).catch(() => 'no box')).toBe('sent')
}

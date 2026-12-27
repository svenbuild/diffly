import { expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { _electron as electron } from 'playwright'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crashApp, electronArgs, expectNoWriteWhileReloading, openCommentForm, reloadAndWait, setHeight } from './app'
import { clickChange, expectFileStart, expectTopLine, holdHighlighting, holdRefresh, leaveEditBeforeRefresh, leaveEditWithoutRefresh, scrollInto, topLine } from './top-line'
import { commentedVersions, expectCommentsAtSeenLines, lineAbove } from './comment-line'
import { distanceFromMiddle, expectInMiddle, search, searchResults } from './search'

const execFileAsync = promisify(execFile)
let app: ElectronApplication
let page: Page
let root: string
let userData: string

test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'diffly-git-e2e-'))
  userData = await mkdtemp(join(tmpdir(), 'diffly-git-e2e-user-'))
  await git(['init'])
  await git(['config', 'user.name', 'Diffly Test'])
  await git(['config', 'user.email', 'diffly@example.test'])
})

test.afterEach(async () => {
  await page?.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app?.close().catch(() => undefined)
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  await rm(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

test('stages a selected hunk and refreshes only the active review entry', { tag: '@gpu' }, async () => {
  const path = join(root, 'file.txt')
  const original = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`)
  await writeFile(path, `${original.join('\n')}\n`)
  await git(['add', '--', 'file.txt'])
  await git(['commit', '-m', 'base'])
  const changed = [...original]
  changed[1] = 'changed near start'
  changed[11] = 'changed in the middle'
  changed[20] = 'changed near end'
  await writeFile(path, `${changed.join('\n')}\n`)

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Stage change', exact: true })).toHaveCount(3)
  await page.getByRole('button', { name: 'Stage change', exact: true }).first().click()

  await expect.poll(async () => (await git(['diff', '--cached'])).stdout).toContain('changed near start')
  expect((await git(['diff', '--cached'])).stdout).not.toContain('changed near end')
  expect((await git(['diff'])).stdout).toContain('changed near end')

  // The file is partly staged now, and the other changes can still be staged from the same view.
  for (const [left, text] of [[2, 'changed near end'], [1, 'changed in the middle']] as const) {
    await expect(page.getByRole('button', { name: 'Stage change', exact: true })).toHaveCount(left)
    await page.getByRole('button', { name: 'Stage change', exact: true }).last().click()
    await expect.poll(async () => (await git(['diff', '--cached'])).stdout).toContain(text)
  }
  await expect(page.getByRole('button', { name: 'Unstage change', exact: true })).toHaveCount(3)
})

test('stages and unstages a change in every tab and updates its buttons', async () => {
  await writeFile(join(root, 'file.txt'), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.txt'), 'changed\n')
  const staged = async () => (await git(['diff', '--cached', '--name-only'])).stdout.trim()

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const scopes = page.getByRole('group', { name: 'Git scope' })
  const stage = page.getByRole('button', { name: 'Stage change', exact: true })
  const unstage = page.getByRole('button', { name: 'Unstage change', exact: true })

  await stage.click()
  await expect(unstage).toBeVisible()
  await expect(stage).toHaveCount(0)
  expect(await staged()).toBe('file.txt')

  await scopes.getByRole('button', { name: /^Staged/ }).click()
  await unstage.click()
  await expect.poll(staged).toBe('')

  await scopes.getByRole('button', { name: /^Unstaged/ }).click()
  await stage.click()
  await expect.poll(staged).toBe('file.txt')
})

for (const [scope, operation] of [['Unstaged', 'Discard'], ['Unstaged', 'Stage'], ['Staged', 'Unstage']] as const) {
  test(`goes on with the next change after ${operation} moved it in the ${scope} tab`, async () => {
    const original = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`)
    const changed = original.with(34, 'last change').with(19, 'second change').toSpliced(1, 1, 'new 1', 'new 2', 'new 3')
    await writeFile(join(root, 'file.txt'), original.join('\n'))
    await git(['add', '.'])
    await git(['commit', '-m', 'base'])
    await writeFile(join(root, 'file.txt'), changed.join('\n'))
    if (scope === 'Staged') await git(['add', '.'])
    // Discard changes the file, Stage and Unstage change the index.
    const source = operation === 'Discard' ? [] : ['--cached']
    const state = async () => (await git(['diff', ...source])).stdout
    const isApplied = async (text: string) => (await state()).includes(text) === (operation === 'Stage')

    await launchGitWorkspace()
    await page.getByRole('group', { name: 'Git scope' }).getByRole('button', { name: new RegExp(`^${scope}`) }).click()
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    const changes = page.locator('.diffly-hunk-actions')
    const apply = async (change: Locator) => {
      await change.getByRole('button', { name: `${operation} change`, exact: true }).click()
      if (operation === 'Discard') await change.getByRole('button', { name: 'Confirm', exact: true }).click()
    }
    await expect(changes).toHaveCount(3)
    const refresh = await holdRefresh(app)
    await apply(changes.first())
    await expect.poll(() => isApplied('new 1')).toBe(true)
    await expect.poll(refresh.waiting).toBe(1)

    // The window still shows the old buttons. They must not change another place.
    const before = await state()
    await apply(changes.last())
    await expect(changes.last().getByRole('alert')).toContainText('PATCH_DOES_NOT_APPLY')
    expect(await state()).toBe(before)

    await refresh.release('refresh')
    await expect(changes).toHaveCount(2)
    await apply(changes.last())
    await expect.poll(() => isApplied('last change')).toBe(true)
    expect(await isApplied('second change')).toBe(false)
  })
}

test('reads the Git list once per Stage and Undo, also when Undo follows at once', async () => {
  await writeFile(join(root, 'file.txt'), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.txt'), 'changed\n')
  const staged = async () => (await git(['diff', '--cached', '--name-only'])).stdout.trim()

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const stage = page.getByRole('button', { name: 'Stage change', exact: true })
  await expect(stage).toBeVisible()
  await app.evaluate(() => {
    const processes = process.mainModule!.require('node:child_process') as typeof import('node:child_process')
    const { spawn } = processes
    Object.assign(globalThis, { listReads: 0 })
    processes.spawn = ((command: string, args: string[], options: object) => {
      if (args.includes('status')) (globalThis as unknown as { listReads: number }).listReads += 1
      return spawn(command, args, options)
    }) as typeof spawn
  })
  const listReads = () => app.evaluate(() => (globalThis as unknown as { listReads: number }).listReads)

  const refresh = await holdRefresh(app)
  await stage.click()
  await expect.poll(refresh.waiting).toBe(1)
  expect(await listReads()).toBe(1)
  expect(await staged()).toBe('file.txt')

  // The window has not shown the staged change yet.
  await page.getByRole('button', { name: 'Undo last change', exact: true }).click()
  await expect.poll(refresh.waiting).toBe(2)
  expect(await listReads()).toBe(2)
  expect(await staged()).toBe('')
  await refresh.release('refresh')
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toHaveCount(0)
  await expect(stage).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Unstage change', exact: true })).toHaveCount(0)
})

for (const opened of ['after', 'during'] as const) test(`refreshes the buttons when Review opens ${opened} the refresh of an undone change`, async () => {
  const names = ['first.txt', 'second.txt']
  for (const name of names) await writeFile(join(root, name), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  for (const name of names) await writeFile(join(root, name), 'changed\n')
  const staged = async () => (await git(['diff', '--cached', '--name-only'])).stdout.trim()

  await launchGitWorkspace()
  const review = page.getByRole('button', { name: 'Review', exact: true })
  const stage = page.getByRole('button', { name: 'Stage change', exact: true })
  const unstage = page.getByRole('button', { name: 'Unstage change', exact: true })
  await review.click()
  await expect(stage).toHaveCount(2)
  await stage.first().click()
  await expect(unstage).toHaveCount(1)
  await expect(stage).toHaveCount(1)
  await expect.poll(staged).toBe('first.txt')
  await page.locator('.directory-tree-host button[data-item-path="second.txt"]').click()

  // Search still offers Undo after Review is closed. With both open, a narrow toolbar has no room for its buttons.
  await review.click()
  await expect(review).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await app.evaluate(({ ipcMain }, hold) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const listHunks = handlers.get('diffly:review:listHunks')!
    const refresh = handlers.get('diffly:refreshDiffSession')!
    const released = new Promise<void>((release) => Object.assign(globalThis, { hunkLoads: 0, refreshed: false, releaseRefresh: release }))
    handlers.set('diffly:refreshDiffSession', async (event, payload) => {
      const result = await refresh(event, payload)
      Object.assign(globalThis, { refreshed: true })
      if (hold) await released
      return result
    })
    handlers.set('diffly:review:listHunks', (event, payload) => {
      (globalThis as unknown as { hunkLoads: number }).hunkLoads += 1
      return listHunks(event, payload)
    })
  }, opened === 'during')
  await page.getByRole('button', { name: 'Undo last change', exact: true }).click()
  await expect.poll(staged).toBe('')
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toHaveCount(0)
  expect(await app.evaluate(() => (globalThis as unknown as { hunkLoads: number }).hunkLoads)).toBe(0)

  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { refreshed: boolean }).refreshed)).toBe(true)

  await review.click()
  if (opened === 'during') {
    // The view is drawn again when the search bar closes. The refresh must not need that.
    await expect(unstage).toHaveCount(1)
    await page.waitForTimeout(1000)
    await app.evaluate(() => (globalThis as unknown as { releaseRefresh(): void }).releaseRefresh())
  }
  await expect(stage).toHaveCount(2)
  await expect(unstage).toHaveCount(0)
})

test('keeps every top bar button clickable in a narrow window after a change was staged', async () => {
  await writeFile(join(root, 'file.txt'), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.txt'), 'changed\n')

  await launchGitWorkspace()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1120, 720))
  await expect.poll(() => page.evaluate(() => Math.abs(window.innerWidth - 1120))).toBeLessThan(5)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Stage change', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toBeEnabled()

  for (const button of await page.locator('.app-top-bar button:enabled').all()) await button.click({ trial: true })
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(page.getByPlaceholder('Search comparison')).toBeVisible()
})

test('resolves a merge conflict with Current and stages the result', async () => {
  const path = join(root, 'file.txt')
  await createConflict(path)
  const conflictContents = await readFile(path, 'utf8')
  const expectedEol = conflictContents.includes('\r\n') ? '\r\n' : '\n'

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await expect(page.getByText('0 of 1 conflicts resolved')).toBeVisible()
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  const finish = page.getByRole('button', { name: 'Resolve & Stage', exact: true })
  await expect(finish).toBeEnabled()
  await finish.click()

  await expect.poll(async () => (await git(['ls-files', '--unmerged'])).stdout).toBe('')
  expect(await readFile(path, 'utf8')).toBe(`current${expectedEol}`)
})

test('lists each search result once, opens it in every tab and replaces it everywhere', async () => {
  for (const name of ['a.txt', 'b.txt']) await writeFile(join(root, name), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'b.txt'), 'token staged\n')
  await git(['add', '.'])
  await writeFile(join(root, 'a.txt'), 'token unstaged\n')
  await writeFile(join(root, 'c.txt'), 'token untracked\n')

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await panel.getByPlaceholder('Search comparison').fill('token')
  await expect(panel.getByText('3 results', { exact: true })).toBeVisible()

  const scopes = page.getByRole('group', { name: 'Git scope' })
  for (const [scope, files] of [['All', ['c.txt', 'a.txt', 'b.txt']], ['Staged', ['b.txt']], ['Unstaged', ['a.txt']]] as const) {
    await scopes.getByRole('button', { name: new RegExp(`^${scope}`) }).click()
    for (const file of files) {
      await panel.getByRole('button', { name: new RegExp(`^${file}:1`) }).click()
      await expect.poll(selectedPath).toBe(file)
    }
  }

  await panel.getByRole('button', { name: 'Replace…' }).click()
  await panel.getByPlaceholder('Replace with').fill('word')
  await panel.getByRole('button', { name: 'Preview', exact: true }).click()
  await panel.getByRole('button', { name: /^Replace in \d+ files$/ }).click()
  for (const [file, text] of [['a.txt', 'word unstaged'], ['b.txt', 'word staged'], ['c.txt', 'word untracked']]) {
    await expect.poll(() => readFile(join(root, file!), 'utf8')).toContain(text)
  }
  expect((await git(['show', ':b.txt'])).stdout).toContain('word staged')

  await page.getByRole('button', { name: 'Undo last change', exact: true }).click()
  for (const [file, text] of [['a.txt', 'token unstaged'], ['b.txt', 'token staged'], ['c.txt', 'token untracked']]) {
    await expect.poll(() => readFile(join(root, file!), 'utf8')).toContain(text)
  }
  expect((await git(['show', ':b.txt'])).stdout).toContain('token staged')
})

test('shows search results and names an unchanged line that a Git compare does not have', async () => {
  // The numbers of both sides differ, and the first changes are far apart.
  const lines = Array.from({ length: 1500 }, (_, line) => `const value${line} = ${line}`)
  for (const name of ['first.ts', 'second.ts']) await writeFile(join(root, name), `${lines.join('\n')}\n`)
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  const changed = lines.map((line, index) => index % 100 === 50 ? `${line} // new` : line)
  for (const name of ['first.ts', 'second.ts']) await writeFile(join(root, name), `added\nadded\n${changed.join('\n')}\n`)
  await launchGitWorkspace()

  await search(page, 'const value1450 = 1450 // new', 2)
  await searchResults(page).last().click()
  await expect.poll(selectedPath).toBe('second.ts')
  await expectInMiddle(page, 'const value1450 = 1450 // new', 1453)

  await search(page, 'const value810 = 810', 4)
  await searchResults(page).filter({ hasText: 'first.ts:813' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Line 813 is not part of this diff.' })).toBeVisible()
  // The bar for the hidden lines is between these two.
  await expectInMiddle(page, 'const value753 = 753')
  await expectInMiddle(page, 'const value847 = 847')

  // Behind the last change the view shows the end of the diff.
  await search(page, 'const value1490 = 1490', 4)
  await page.evaluate(() => {
    // A notice goes away on its own after this time.
    const wait = window.setTimeout
    Object.assign(window, { setTimeout: (done: () => void, time: number) => time === 2200 ? 0 : wait(done, time) })
  })
  await searchResults(page).filter({ hasText: 'first.ts:1493' }).click()
  const notice = page.getByRole('status').filter({ hasText: 'is not part of this diff.' })
  await expect(notice).toHaveText('Line 1493 is not part of this diff.')
  await expect.poll(() => distanceFromMiddle(page, 'const value1453 = 1453')).toBeLessThan(0.5)

  // The next jump takes the notice away, and opens its file when it is collapsed.
  await search(page, 'const value550 = 550 // new', 2)
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Expand file diff', exact: true })).toHaveCount(2)
  await searchResults(page).first().click()
  await expectInMiddle(page, 'const value550 = 550 // new', 553)
  await expect(notice).toHaveCount(0)
})

test('shows a search result of the old version in the diff and keeps the unsaved text', async () => {
  const lines = Array.from({ length: 300 }, (_, line) => `const value${line} = ${line}`)
  await writeFile(join(root, 'file.ts'), lines.join('\n'))
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.ts'), lines.toSpliced(200, 1).with(5, 'const changed = 5').join('\n'))
  await launchGitWorkspace()
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  await edit.click()
  const editor = page.getByRole('region', { name: 'Editing file.ts' })
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await page.keyboard.type('// unsaved ')
  await expect(editor.getByText('// unsaved')).toBeVisible()

  await search(page, 'const value200 = 200', 1)
  await searchResults(page).click()
  await expect(editor).toHaveCount(0)
  await expectInMiddle(page, 'const value200 = 200', 201)
  await expect(page.getByRole('button', { name: 'Save All (1)', exact: true })).toBeVisible()
  await edit.click()
  await expect(editor.getByText('// unsaved')).toBeVisible()
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(root, 'file.ts'), 'utf8')).toContain('// unsaved const value0')
})

test('shows a search result of the old version in the tab that has its line', async () => {
  // Five results from each of the four tabs.
  test.slow()
  const lines = Array.from({ length: 300 }, (_, line) => `const value${line} = ${line}`)
  const write = (name: string, text: string[]) => writeFile(join(root, name), text.join('\n'))
  await write('file.ts', lines)
  await write('other.ts', lines.map((line) => `other ${line}`))
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  // Every version has other line numbers. Line 50 is only gone in the staged one, 101 also in the file,
  // 200 only in the file, and the new line 150 is only in the staged one.
  await write('file.ts', ['staged', ...lines.with(150, 'const index150 = 150').filter((_, line) => line !== 50 && line !== 101)])
  await write('other.ts', lines.map((line) => `other ${line}`).toSpliced(150, 1))
  await git(['add', '.'])
  await write('file.ts', ['new', 'new', 'new', ...lines.filter((_, line) => line !== 101 && line !== 200)])
  await write('new.ts', ['new'])
  await launchGitWorkspace()
  // So low that every line can be in the middle.
  await setHeight(page, 400)
  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  await edit.click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.type('// unsaved ')
  await edit.click()

  const tabs = page.getByRole('group', { name: 'Git scope' })
  for (const [text, number, file, lineScope = 'All files'] of [
    ['const value50 = 50', 51, 'file.ts'],
    ['const value101 = 101', 102, 'file.ts'],
    ['const value200 = 200', 201, 'file.ts'],
    ['const index150 = 150', 150, 'file.ts', 'Deleted lines'],
    ['other const value150 = 150', 151, 'other.ts'],
  ] as const) {
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
    await panel.getByPlaceholder('Search comparison').fill(text)
    await panel.getByLabel('Search scope').selectOption(lineScope)
    const result = searchResults(page).filter({ hasText: `${file}:${number}` }).first()
    await expect(result).toContainText(text)
    for (const tab of ['All', 'Staged', 'Unstaged', 'Untracked']) {
      await tabs.getByRole('button', { name: new RegExp(`^${tab}`) }).click()
      await edit.click()
      await expect(page.locator('.workspace-editor [contenteditable="true"]')).toBeVisible()
      await result.click()
      await expect(page.locator('.workspace-editor')).toHaveCount(0)
      await expect.poll(selectedPath).toBe(file)
      await test.step(`${text} from ${tab}`, () => expectInMiddle(page, text, number))
      await expect(page.getByRole('button', { name: 'Save All (1)', exact: true })).toBeVisible()
      // The same without Edit.
      if (number !== 51 && number !== 201) continue
      await tabs.getByRole('button', { name: new RegExp(`^${tab}`) }).click()
      await result.click()
      await test.step(`${text} from ${tab} without Edit`, () => expectInMiddle(page, text, number))
    }
    await page.getByRole('button', { name: 'Search', exact: true }).click()
  }
})

test('opens the edited copy of an old version for a search result in it', async () => {
  await writeFile(join(root, 'a.txt'), 'first\nword\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'a.txt'), 'first\n')
  await git(['commit', '-am', 'remove a line'])
  await writeFile(join(root, 'new.txt'), 'new\n')
  await launchGitWorkspace()
  await openLastCommit()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await panel.getByPlaceholder('Search comparison').fill('word')
  await panel.getByRole('button', { name: 'Replace…' }).click()
  await panel.getByPlaceholder('Replace with').fill('changed')
  await panel.getByRole('button', { name: 'Preview', exact: true }).click()
  await panel.getByRole('button', { name: 'Replace in 1 files', exact: true }).click()
  await panel.getByPlaceholder('Search comparison').fill('changed')
  // Replace has opened Edit, which shows the new version.
  await expect(page.locator('.workspace-editor [contenteditable="true"]')).toContainText('first')
  await searchResults(page).filter({ hasText: 'a.txt' }).first().click()
  await expect(page.locator('.workspace-editor [contenteditable="true"]')).toContainText('changed')
})

test('shows a search result of the old version of a commit in the diff', async () => {
  const lines = Array.from({ length: 300 }, (_, line) => `const value${line} = ${line}`)
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(root, name), lines.join('\n'))
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  for (const name of ['a.ts', 'b.ts']) await writeFile(join(root, name), lines.toSpliced(200, 1).join('\n'))
  await git(['commit', '-am', 'remove a line'])
  await writeFile(join(root, 'new.ts'), 'new\n')
  await launchGitWorkspace()
  await openLastCommit()
  await selectFile('a.ts')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.type('// unsaved ')
  await search(page, 'const value200 = 200', 2)
  for (const file of ['b.ts', 'a.ts']) {
    await searchResults(page).filter({ hasText: file }).click()
    await expect(page.locator('.workspace-editor')).toHaveCount(0)
    await expect.poll(selectedPath).toBe(file)
    await expectInMiddle(page, 'const value200 = 200', 201)
    await expect(page.getByRole('button', { name: 'Save All (1)', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('region', { name: `Editing ${file}` }).locator('[data-caret]')).toBeVisible()
  }
  await expect(page.getByRole('region', { name: 'Editing a.ts' }).getByText('// unsaved')).toBeVisible()
})

test('leaves the focus in the search when a file that opens slowly is shown', async () => {
  await writeChangedFiles(['a.txt', 'b.txt'])
  await launchGitWorkspace()
  await selectFile('a.txt')
  const release = await holdBack('diffly:openDiffEntry')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await release.called()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
  const field = page.getByPlaceholder('Search comparison')
  await field.click()
  await page.keyboard.type('chan')
  await release()
  const text = page.locator('.workspace-editor [contenteditable="true"]')
  await expect(text).toContainText('changed a.txt')
  // The editor takes the focus some frames later.
  await page.waitForTimeout(500)
  await page.keyboard.type('ged')
  await expect(field).toHaveValue('changed')

  // A click on a file or a result still goes to the editor.
  for (const target of [page.getByRole('treeitem', { name: /b\.txt/ }), searchResults(page).filter({ hasText: 'a.txt' })]) {
    await target.click()
    await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  }
})

test('puts the caret at a search result in another file', async () => {
  const lines = Array.from({ length: 300 }, (_, line) => `const value${line} = ${line}`)
  const names = ['large.ts', 'other.ts', 'small.ts']
  const write = async (...added: string[]) => {
    for (const name of names) await writeFile(join(root, name), [...added, ...lines.slice(name === 'small.ts' ? 180 : 0)].join('\n'))
  }
  await write()
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await write('new')
  await launchGitWorkspace()
  await selectFile('other.ts')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await search(page, 'const value250 = 250', 6)
  const row = page.locator('.workspace-editor [contenteditable="true"] [data-line]').filter({ hasText: 'const value250 = 250' })
  for (const [name, line] of [['small.ts', 72], ['large.ts', 252], ['small.ts', 72]] as const) {
    await searchResults(page).filter({ hasText: `${name}:${line}` }).click()
    await expect(page.getByRole('region', { name: `Editing ${name}` })).toBeVisible()
    await expect(row).toHaveAttribute('data-editor-active-line')
    await expect(row).toBeInViewport()
  }
  // Without a result a file opens at its start, also one that had a result before.
  await selectFile('large.ts')
  await expect(page.locator('.workspace-editor [data-line="1"][data-editor-active-line]')).toBeVisible()
})

test('stays in the file that was selected while a search result was still loading', async () => {
  await writeChangedFiles(['a.txt', 'b.txt'])
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: 'Editing a.txt' })
  await expect(editor.locator('[data-caret]')).toBeVisible()
  await search(page, 'changed b.txt', 1)
  const release = await holdBack('diffly:documents:open')
  await searchResults(page).first().click()
  await release.called()
  await selectFile('a.txt')
  await expect(editor.locator('[contenteditable="true"]')).toContainText('changed a.txt')
  await release()
  // The late result would come within a few frames.
  await page.waitForTimeout(500)
  await expect(editor.locator('[contenteditable="true"]')).toContainText('changed a.txt')
  await expect(page.getByRole('region', { name: 'Editing b.txt' })).toHaveCount(0)
})

for (const [size, length] of [['small', 120], ['large', 600]] as const) {
  test(`goes on at the same place of a ${size} file after a reload in Edit`, async () => {
    const path = join(root, 'file.ts')
    const lines = Array.from({ length }, (_, line) => `const value${line} = ${line}`)
    for (const name of ['file.ts', 'next.ts']) await writeFile(join(root, name), lines.join('\n'))
    await git(['add', '.'])
    await git(['commit', '-m', 'base'])
    for (const name of ['file.ts', 'next.ts']) await writeFile(join(root, name), ['new', ...lines].join('\n'))
    await launchGitWorkspace()
    await selectFile('file.ts')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('.workspace-editor')
    const host = editor.locator('.workspace-editor-host')
    const caret = editor.locator('[data-caret]')
    const row = editor.locator('[contenteditable="true"] [data-line]').filter({ hasText: 'const value80 ' })
    await expect(caret).toBeVisible()
    await expect(async () => {
      await host.evaluate((element) => { element.scrollTop = 900 })
      await expect(row).toBeInViewport({ timeout: 500 })
    }).toPass()
    await row.click({ position: { x: (await row.boundingBox())!.width - 10, y: 5 } })
    await expect(row).toHaveAttribute('data-editor-active-line')
    await page.keyboard.type(' one')
    await expect(row).toHaveText('const value80 = 80 one')
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => readFile(path, 'utf8')).toContain('80 one')
    const top = async () => (await row.boundingBox())?.y ?? Infinity
    const before = await top()

    await reloadComparison()
    await expect(row).toHaveAttribute('data-editor-active-line')
    await expect(caret).toBeVisible()
    await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(3)
    await page.keyboard.type(' two')
    await expect(row).toHaveText('const value80 = 80 one two')

    // Save All before the reload, and lines that another program has added.
    await page.keyboard.press('F5')
    await page.getByRole('dialog').getByRole('button', { name: 'Save All', exact: true }).click()
    await expect.poll(() => readFile(path, 'utf8')).toContain('80 one two')
    await expect(row).toHaveAttribute('data-editor-active-line')
    await expect(caret).toBeVisible()
    await writeFile(path, `${'above\n'.repeat(12)}${await readFile(path, 'utf8')}`)
    await reloadComparison()
    await expect(row).toHaveAttribute('data-line', '94')
    await expect(caret).toBeVisible()
    await page.keyboard.type(' three')
    await expect(row).toHaveText('const value80 = 80 one two three')
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => readFile(path, 'utf8')).toContain('80 one two three')

    // Another file still opens at its start.
    await selectFile('next.ts')
    await expect(editor.locator('[data-line="1"][data-editor-active-line]')).toBeVisible()
  })
}

function selectedPath() {
  return page.evaluate(() => (window as unknown as {
    __difflyE2E: { getState(): { selectedRelativePath: string | null } }
  }).__difflyE2E.getState().selectedRelativePath)
}

test('keeps the selected file when the comparison is reloaded twice', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')

  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')
  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')
  await selectFile('b.txt')
})

test('keeps collapsed files collapsed when a change is staged and on reload', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  const collapsed = page.getByRole('button', { name: 'Expand file diff', exact: true })
  const open = page.getByRole('button', { name: 'Collapse file diff', exact: true })
  await expect(open).toHaveCount(3)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  await expect(collapsed).toHaveCount(3)

  // Only an open file has the button to stage its change.
  await collapsed.first().click()
  await page.getByRole('button', { name: 'Stage change', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Unstage change', exact: true })).toBeVisible()
  await expect(collapsed).toHaveCount(2)
  await expect(open).toHaveCount(1)

  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  await expect(collapsed).toHaveCount(3)
  await reloadComparison()
  await expect(collapsed).toHaveCount(3)
  await expect(open).toHaveCount(0)

  // Another repository with the same file names starts open.
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  const other = join(root, 'other')
  await execFileAsync('git', ['clone', '--quiet', root, other])
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(other, name), 'other\n')
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog
  }, other)
  await page.getByRole('button', { name: 'Open Git repository…', exact: true }).click()
  await expect(open).toHaveCount(3)
  await expect(collapsed).toHaveCount(0)
})

test('keeps loading while the old comparison is drawn during a reload', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')

  const release = await holdBack('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await release.called()
  // Draws the diffs again. The loading screen covers the button for the mouse.
  await page.locator('.view-mode-button').evaluate((button) => (button as HTMLButtonElement).click())
  await page.waitForTimeout(500)
  await expect(page.locator('.compare-loading-overlay')).toBeVisible()
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  expect(await selectedPath()).toBe('c.txt')
})

test('ends loading after a reload with the editor open and keeps unsaved text', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.getByRole('region', { name: /Editing.*c.txt/ })
  const text = editor.locator('[contenteditable="true"]').first()
  await expect(text).toBeVisible()

  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')
  await expect(text).toContainText('changed c.txt')

  await text.click()
  await page.keyboard.type('unsaved ')
  await page.keyboard.press('F5')
  const dialog = page.getByRole('dialog', { name: /Unsaved changes/ })
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(text).toContainText('unsaved ')
  expect(await readFile(join(root, 'c.txt'), 'utf8')).not.toContain('unsaved ')

  await reloadComparison(async () => {
    await page.keyboard.press('F5')
    await dialog.getByRole('button', { name: 'Save All', exact: true }).click()
  })
  expect(await selectedPath()).toBe('c.txt')
  await expect(text).toContainText('unsaved ')
  expect(await readFile(join(root, 'c.txt'), 'utf8')).toContain('unsaved ')
})

test('writes nothing with Enter on Discard or Replace All while a Git compare reloads', async () => {
  await writeFile(join(root, 'a.txt'), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'a.txt'), 'changed\n')
  await launchGitWorkspace()
  const before = await readFile(join(root, 'a.txt'), 'utf8')
  await page.getByRole('group', { name: 'Git scope' }).getByRole('button', { name: /^Unstaged/ }).click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const change = page.locator('.diffly-hunk-actions').first()
  await change.getByRole('button', { name: 'Discard change', exact: true }).click()
  const first = await holdBack('diffly:createDiffSession')
  await expectNoWriteWhileReloading(app, change.getByRole('button', { name: 'Confirm', exact: true }), { called: first.called, release: first })

  await search(page, 'changed', 1)
  const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
  await panel.getByRole('button', { name: 'Replace…' }).click()
  await panel.getByPlaceholder('Replace with').fill('text')
  await panel.getByRole('button', { name: 'Preview', exact: true }).click()
  const second = await holdBack('diffly:createDiffSession')
  await expectNoWriteWhileReloading(app, panel.getByRole('button', { name: /^Replace in \d+ files$/ }), { called: second.called, release: second })
  expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe(before)
})

test('accepts no text in the editor while the comparison reloads', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.getByRole('region', { name: /Editing.*c.txt/ }).locator('[contenteditable="true"]').first()
  await text.click()

  const release = await holdBack('diffly:createDiffSession')
  await reloadComparison(async () => {
    await page.keyboard.press('F5')
    await page.locator('.compare-loading-overlay').waitFor()
    await page.keyboard.insertText('typed too late')
    await release()
  })
  await expect(text).toContainText('changed c.txt')
  const dirty = () => page.evaluate(() =>
    (window as unknown as { __difflyE2E: { getState(): { activeDocumentDirty: boolean } } }).__difflyE2E.getState().activeDocumentDirty)
  expect(await dirty()).toBe(false)
  await expect(page.getByRole('button', { name: /Save All/ })).toHaveCount(0)
  await text.click()
  await page.keyboard.type('typed after ')
  expect(await dirty()).toBe(true)
})

test('keeps loading after a reload until the editor shows the new document', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.getByRole('region', { name: /Editing.*c.txt/ }).locator('[contenteditable="true"]').first()
  await text.click()

  const release = await holdBack('diffly:openDiffEntry')
  await page.keyboard.press('F5')
  await release.called()
  // The document is open by now, only its comparison is still missing.
  await page.waitForTimeout(500)
  await expect(page.locator('.compare-loading-overlay')).toBeVisible()
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)

  await expect(text).toBeFocused()
  await page.keyboard.type('typed after ')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => readFile(join(root, 'c.txt'), 'utf8')).toContain('typed after ')
})

test('keeps loading after a reload while the document is still being opened', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.getByRole('region', { name: /Editing.*c.txt/ }).locator('[contenteditable="true"]').first()
  await text.click()

  const release = await holdBack('diffly:documents:open')
  await page.keyboard.press('F5')
  await release.called()
  // The comparison is loaded by now, only the document is still missing.
  await page.waitForTimeout(500)
  await expect(page.locator('.compare-loading-overlay')).toBeVisible()
  await page.keyboard.insertText('typed too early')
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)

  await expect(text).toContainText('changed c.txt')
  await expect(page.getByRole('button', { name: /Save All/ })).toHaveCount(0)
  await expect(text).toBeFocused()
  await page.keyboard.type('typed after ')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => readFile(join(root, 'c.txt'), 'utf8')).toContain('typed after ')
  expect(await readFile(join(root, 'c.txt'), 'utf8')).not.toContain('typed too early')
})

test('ends loading after a reload when the editor cannot show the file', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('c.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [contenteditable="true"]').first()).toBeVisible()
  await writeFile(join(root, 'c.txt'), Buffer.from([0, 1, 2, 0, 255, 0]))

  await reloadComparison()
  await expect(page.getByRole('alert').first()).toBeVisible()
})

test('opens the file again when unsaved text was discarded but the reload failed', async () => {
  await writeChangedFiles(['a.txt'])
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]').first()
  await text.click()
  await page.keyboard.type('unsaved ')
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('diffly:createDiffSession')
    ipcMain.handle('diffly:createDiffSession', () => { throw new Error('Reload failed') })
  })
  await page.keyboard.press('F5')
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard All', exact: true }).click()
  await expect(page.getByText(/Reload failed/)).toBeVisible()
  await expect(text).toContainText('changed a.txt')
  await expect(text).not.toContainText('unsaved')
})

test('opens the file again when unsaved text was discarded on the way to the settings', async () => {
  await writeChangedFiles(['a.txt'])
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]').first()
  await text.click()
  await page.keyboard.type('unsaved ')
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('dialog', { name: 'Unsaved changes' }).getByRole('button', { name: 'Discard All', exact: true }).click()
  await page.locator('.settings-view').getByRole('button', { name: /Close/ }).first().click()
  await expect(text).toContainText('changed a.txt')
  await expect(text).not.toContainText('unsaved')
})

test('asks before a started resolution is lost with the window', async () => {
  await createConflict(join(root, 'a.txt'))
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await expect(page.getByText('1 of 1 conflicts resolved')).toBeVisible()
  // The real question is a native box, which a test cannot answer.
  const closeWindow = async (answer: boolean) => {
    await page.evaluate((answer) => {
      window.confirm = (question) => {
        document.body.dataset.question = question
        return answer
      }
    }, answer)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  }
  await closeWindow(false)
  await expect.poll(() => page.evaluate(() => document.body.dataset.question)).toContain('started resolution')
  await page.waitForTimeout(300)
  await expect(page.getByText('1 of 1 conflicts resolved')).toBeVisible()
  const closed = page.waitForEvent('close')
  await closeWindow(true)
  await closed
})

test('removes the lines of a conflict that were clicked, one after the other', async () => {
  const path = join(root, 'a.txt')
  const lines = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`)
  await createConflictFrom((side) => writeFile(path, `${lines.join('\n').replace('line 10', side ?? 'line 10')}\n`))
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await page.getByRole('button', { name: 'Edit manually', exact: true }).click()
  const rows = page.locator('.conflict-manual-editor [contenteditable="true"] [data-line]')
  // With the empty line at the end.
  await expect(rows).toHaveCount(35)
  for (const [index, marker] of ['<<<<<<<', '=======', '>>>>>>>'].entries()) {
    const row = rows.filter({ hasText: marker })
    // The browser reports a click and a selection a little later, on a busy machine after the next key.
    await expect(async () => {
      // Before the text, so that the caret is at the start of the line.
      await row.click({ position: { x: 1, y: 5 } })
      await page.waitForTimeout(200)
      await page.keyboard.press('Shift+ArrowDown')
      await page.waitForTimeout(200)
      await expect(page.locator('.conflict-manual-editor [data-selection-range]')).not.toHaveCount(0, { timeout: 500 })
    }).toPass()
    await page.keyboard.press('Delete')
    await expect(row).toHaveCount(0)
    await expect(rows).toHaveCount(34 - index)
  }
  await page.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect.poll(unmergedFiles).toEqual([])
  const resolved = [...lines.slice(0, 9), 'ours', 'theirs', ...lines.slice(10)]
  expect((await readFile(path, 'utf8')).replaceAll('\r\n', '\n')).toBe(`${resolved.join('\n')}\n`)
})

test('asks about an emptied conflict although closing was allowed before it was started', async () => {
  await createConflict(join(root, 'a.txt'))
  await launchGitWorkspace()
  // The allowed closing does not happen, like an update that could not be installed.
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const close = handlers.get('diffly:workspace:closeDecision')!
    const decisions: unknown[] = []
    Object.assign(globalThis, { decisions, allowClosing: () => handlers.set('diffly:workspace:closeDecision', close) })
    handlers.set('diffly:workspace:closeDecision', (_event, payload) => { decisions.push(payload) })
  })
  const requestClose = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  const decisions = () => app.evaluate(() => (globalThis as unknown as { decisions: unknown[] }).decisions)
  await requestClose()
  await expect.poll(decisions).toEqual([{ allow: true }])

  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await page.getByRole('button', { name: 'Edit manually', exact: true }).click()
  await page.locator('.merge-conflict-viewer [contenteditable="true"]').first().click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.press('Delete')
  await expect(page.locator('.merge-conflict-viewer')).not.toContainText('<<<<<<<')
  // The real question is a native box, which a test cannot answer.
  await page.evaluate(() => { window.confirm = () => false })
  await requestClose()
  await expect.poll(async () => (await decisions()).length).toBe(2)
  const answers = await decisions()
  await app.evaluate(() => (globalThis as unknown as { allowClosing: () => void }).allowClosing())
  expect(answers).toEqual([{ allow: true }, { allow: false }])
})

test('leaves no old editor behind when the comparison cannot be loaded again', async () => {
  await writeChangedFiles(['a.txt'])
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('.workspace-editor [contenteditable="true"]').first()).toBeVisible()
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('diffly:openDiffEntry')
    ipcMain.handle('diffly:openDiffEntry', () => { throw new Error('Comparison failed') })
  })

  await reloadComparison()
  await expect(page.getByRole('alert').filter({ hasText: 'Comparison failed' })).toBeVisible()
  await expect(page.locator('.workspace-editor [contenteditable="true"]')).toHaveCount(0)
})

test('shows a file again after one that cannot be edited as text', async () => {
  await writeFile(join(root, 'b.txt'), Buffer.from([0, 1, 2, 0, 255, 0]))
  await writeChangedFiles(['a.txt'])
  await writeFile(join(root, 'b.txt'), 'text now\n')
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]').first()
  await text.click()
  await page.keyboard.type('typed ')

  await selectFile('b.txt')
  await expect(page.getByRole('alert').first()).toBeVisible()
  await expect(text).toHaveCount(0)
  await selectFile('a.txt')
  await expect(text).toContainText('typed ')
})

test('keeps loading in the editor when the reloaded file turned binary', async () => {
  await writeFile(join(root, 'a.txt'), 'base\n')
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'a.txt'), 'changed\n')
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.locator('.workspace-editor [contenteditable="true"]').first().click()
  await writeFile(join(root, 'a.txt'), Buffer.from([0, 1, 2, 0, 255, 0]))

  const release = await holdBack('diffly:documents:open')
  await page.keyboard.press('F5')
  // A file watcher may open the document too, so wait for the new session itself.
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __difflyE2E: { getState(): { loading: boolean } } }).__difflyE2E.getState().loading)).toBe(false)
  await release.called()
  await page.waitForTimeout(500)
  await expect(page.locator('.compare-loading-overlay')).toBeVisible()
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect(page.getByRole('alert').first()).toBeVisible()
})

test('goes on typing at the same place after a reload that failed', async () => {
  await writeChangedFiles(['a.txt'])
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const text = page.locator('.workspace-editor [contenteditable="true"]').first()
  // Without a click: its late selection change could move the caret back.
  await expect(page.locator('.workspace-editor [data-caret]')).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Home')
  for (let step = 0; step < 3; step += 1) await page.keyboard.press('ArrowRight')
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('diffly:createDiffSession')
    // Slow enough for the loading screen to take the focus.
    ipcMain.handle('diffly:createDiffSession', async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      throw new Error('Reload failed')
    })
  })

  await reloadComparison()
  await expect(page.getByText(/Reload failed/)).toBeVisible()
  await page.keyboard.type('X')
  await expect(text).toContainText('chaXnged a.txt')
})

test('reloads an untouched conflict and never drops a started resolution', async () => {
  const path = join(root, 'file.txt')
  await createConflict(path)
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await expect(page.getByText('0 of 1 conflicts resolved')).toBeVisible()

  await writeFile(path, (await readFile(path, 'utf8')).replace('current', 'changed outside'))
  await reloadComparison()
  await expect(page.locator('.merge-conflict-viewer').getByText('changed outside')).toBeVisible()

  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await expect(page.getByText('1 of 1 conflicts resolved')).toBeVisible()
  await page.keyboard.press('F5')
  await expect(page.getByText(/started resolution/)).toBeVisible()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect(page.getByText('1 of 1 conflicts resolved')).toBeVisible()

  await page.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect.poll(async () => (await git(['ls-files', '--unmerged'])).stdout).toBe('')
  expect(await readFile(path, 'utf8')).toContain('changed outside')
  await expect(page.getByText(/started resolution/)).toHaveCount(0)
  await reloadComparison()
  await expect(page.getByText(/started resolution/)).toHaveCount(0)
})

test('keeps a resolution that is started while the comparison reloads', async () => {
  await createConflict(join(root, 'file.txt'))
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const accept = page.getByRole('button', { name: 'Accept current change', exact: true })
  await expect(accept).toBeVisible()

  const release = await holdBack('diffly:createDiffSession')
  await reloadComparison(async () => {
    await page.keyboard.press('F5')
    await page.locator('.compare-loading-overlay').waitFor()
    // The loading screen covers the button for the mouse, not for the keyboard.
    await accept.evaluate((button) => (button as HTMLButtonElement).click())
    await release()
  })
  await expect(page.getByText(/started resolution/)).toBeVisible()
  await expect(page.getByText('1 of 1 conflicts resolved')).toBeVisible()
})

test('keeps a started resolution while another conflict is selected', async () => {
  await createConflict(join(root, 'a.txt'), join(root, 'b.txt'))
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const viewer = page.locator('.merge-conflict-viewer')
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await expect(viewer.getByText('1 of 1 conflicts resolved')).toBeVisible()

  await selectFile('b.txt')
  await selectFile('a.txt')
  await expect(viewer.getByText('1 of 1 conflicts resolved')).toBeVisible()
  await viewer.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect.poll(unmergedFiles).toEqual(['b.txt'])
  expect((await readFile(join(root, 'a.txt'), 'utf8')).trim()).toBe('current')

  await selectFile('b.txt')
  await expect(viewer.locator('header strong')).toHaveText('b.txt')
  await expect(viewer.getByText('0 of 1 conflicts resolved')).toBeVisible()
})

test('keeps a started resolution while a file without a conflict, another mode or Back is clicked', async () => {
  await createConflict(join(root, 'a.txt'))
  await writeFile(join(root, 'new.txt'), 'new\n')
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const viewer = page.locator('.merge-conflict-viewer')
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await expect(viewer.getByText('1 of 1 conflicts resolved')).toBeVisible()

  await selectFile('new.txt')
  await expect(viewer.getByText('Finish or reset this conflict to open new.txt')).toBeVisible()
  const banner = page.locator('.error-banner')
  for (const name of ['Edit', 'Review', 'Back']) {
    await page.getByRole('button', { name, exact: true }).click()
    await expect(banner).toHaveText('The conflict has a started resolution. Finish it or press Reset first.')
  }
  await expect(page.getByRole('button', { name: 'Comments', exact: true })).toHaveCount(0)
  await selectFile('a.txt')
  await expect(viewer.getByText('1 of 1 conflicts resolved')).toBeVisible()

  // Once it is reset, the selected file decides again.
  await selectFile('new.txt')
  await viewer.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(page.getByText('Select a conflicted file to resolve.')).toBeVisible()
  await expect(banner).toHaveCount(0)
  await selectFile('a.txt')
  await expect(viewer.getByText('0 of 1 conflicts resolved')).toBeVisible()
})

for (const typed of [true, false]) {
  test(`${typed ? 'stops Replace before it drops text typed into' : 'shows the replaced text in'} an open copy of a committed file`, async () => {
    await writeFile(join(root, 'a.txt'), 'first\nword\n')
    await writeFile(join(root, 'b.txt'), 'word\n')
    await git(['add', '.'])
    await git(['commit', '-m', 'files'])
    await writeFile(join(root, 'c.txt'), 'untracked\n')
    await launchGitWorkspace()
    await openLastCommit()
    await selectFile('a.txt')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await page.getByRole('button', { name: 'File', exact: true }).click()
    const editor = page.getByRole('region', { name: 'Editing a.txt' })
    const input = editor.locator('[contenteditable="true"]')
    await expect(input).toContainText('first')
    if (typed) {
      await input.click()
      await page.keyboard.press('ControlOrMeta+Home')
      await page.keyboard.type('typed ')
      await expect(input).toContainText('typed first')
    }

    await page.getByRole('button', { name: 'Search', exact: true }).click()
    const panel = page.getByRole('complementary', { name: 'Search entire comparison' })
    await panel.getByPlaceholder('Search comparison').fill('word')
    await panel.getByRole('button', { name: 'Replace…' }).click()
    await panel.getByPlaceholder('Replace with').fill('changed')
    if (!typed) await panel.getByPlaceholder('Path filter').fill('a.txt')
    await panel.getByRole('button', { name: 'Preview', exact: true }).click()
    await panel.getByRole('button', { name: /^Replace in \d+ files$/ }).click()
    if (typed) {
      await expect(panel.getByText('Nothing was replaced: your copy of a.txt has edits')).toBeVisible()
      await selectFile('b.txt')
      await expect(page.getByRole('region', { name: 'Editing b.txt' }).locator('[contenteditable="true"]')).toContainText('word')
      await selectFile('a.txt')
    }
    await expect(input).toContainText(typed ? 'word' : 'changed')

    const copy = join(userData, 'copy.txt')
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, copy)
    await editor.getByRole('button', { name: 'Save as…', exact: true }).click()
    await expect.poll(() => readFile(copy, 'utf8').catch(() => '')).toBe(typed ? 'typed first\nword\n' : 'first\nchanged\n')
  })
}

test('keeps a comment beside its line when another program changes the file', async () => {
  const lines = await openReviewAtLine40()
  const input = page.getByRole('textbox', { name: 'Comment', exact: true })
  const notice = page.locator('.diffly-comment-moved')
  await (await openCommentForm(page.locator('[data-column-number="40"]').last())).fill('typed at line 40')

  const top = Array.from({ length: 12 }, (_, index) => `top ${index}`)
  await writeUnlocked(join(root, 'file.txt'), [...top, ...lines].join('\n'))
  await reloadComparison()
  await expect(input).toHaveValue('typed at line 40')
  await expect(notice).toBeEmpty()
  await expect.poll(() => lineAbove(page)).toContain('changed 40')

  // The line itself changes too, so nobody knows whether the comment still fits.
  await writeUnlocked(join(root, 'file.txt'), [...top, ...lines].join('\n').replace('changed 40', 'changed again'))
  await reloadComparison()
  await expect(notice).toContainText('It was for line 40: “changed 40”')
  await expect(input).toHaveValue('typed at line 40')
  await expect.poll(() => lineAbove(page)).toContain('changed again')

  await page.getByRole('button', { name: 'Save comment', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Review thread', exact: true }).getByText('typed at line 40')).toBeVisible()
  await reloadComparison()
  await expect(page.getByRole('region', { name: 'Review thread', exact: true })).toHaveCount(1)
  await expect(input).toHaveCount(0)
})

test('lists the changes of a file that has the same change twice', async () => {
  const lines = Array.from({ length: 60 }, (_, index) => index % 30 === 10 ? 'same' : `line ${index}`)
  await writeFile(join(root, 'file.txt'), lines.join('\n'))
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.txt'), lines.join('\n').replaceAll('same', 'other'))
  await git(['commit', '-am', 'second'])
  await writeNewFile('new.txt', 3)
  await launchGitWorkspace()
  await openLastCommit()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  await selectFile('file.txt')
  await page.getByRole('tab', { name: 'Changes', exact: true }).click()
  await expect(page.locator('.hunk-review-list section')).toHaveCount(2)
  await page.getByRole('tab', { name: 'Threads', exact: true }).click()
  await expect(page.locator('.hunk-review-list')).toHaveCount(0)
})

test('sends a comment to the line that was on screen when a Git file has changed since', async () => {
  const { before, after } = commentedVersions()
  await writeFile(join(root, 'file.txt'), before)
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, 'file.txt'), after)
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await expectCommentsAtSeenLines(page, join(root, 'file.txt'), after)
})

test('keeps a started reply in the list of comments when its line changes', async () => {
  const lines = await openReviewAtLine40()
  await (await openCommentForm(page.locator('[data-column-number="40"]').last())).fill('Please rename')
  await page.getByRole('button', { name: 'Save comment', exact: true }).click()
  await page.getByRole('textbox', { name: 'Reply', exact: true }).fill('typed beside the line')

  await writeFile(join(root, 'file.txt'), lines.join('\n').replace('changed 40', 'changed again'))
  await reloadComparison()
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  const thread = page.locator('.thread-panel article')
  const reply = thread.getByPlaceholder('Reply…')
  await expect(reply).toHaveValue('typed beside the line')
  await reply.fill('typed on in the list')
  await reloadComparison()
  await expect(reply).toHaveValue('typed on in the list')

  const sendTwice = () => thread.getByRole('button', { name: 'Reply', exact: true }).evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await sendTwice()
  await expect(thread).toHaveCount(0)
  await page.getByLabel('Filter review threads').selectOption('outdated')
  await expect(thread.getByText('typed on in the list')).toHaveCount(1)
  await expect(reply).toHaveValue('')
  await reply.fill('typed only in the list')
  await sendTwice()
  await expect(reply).toHaveValue('')
  await reloadComparison()
  await expect(thread.locator('.comment p')).toHaveText(['Please rename', 'typed on in the list', 'typed only in the list'])
})

test('keeps a review comment that was typed right before a reload', async () => {
  await writeChangedFiles(['a.txt', 'b.txt'])
  await launchGitWorkspace()
  const openComments = async () => {
    await page.getByRole('button', { name: 'Review', exact: true }).click()
    await page.getByRole('button', { name: 'Comments', exact: true }).click()
  }
  // A function, because a restart gives another page.
  const comment = () => page.getByPlaceholder('Add a multiline review comment…')
  await openComments()
  await comment().fill('typed right before F5')
  await reloadComparison()
  await expect(comment()).toHaveValue('typed right before F5')

  const release = await holdBack('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await release.called()
  await comment().fill('typed during the reload')
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect(comment()).toHaveValue('typed during the reload')

  // After a restart it is still there, and not in the field of another file.
  await page.waitForTimeout(500)
  await page.evaluate(() => window.diffly.workspaceLifecycle.respondToClose(true)).catch(() => undefined)
  await app.close().catch(() => undefined)
  await launchGitWorkspace()
  await openComments()
  await expect(comment()).toHaveValue('typed during the reload')
  await selectFile('b.txt')
  await expect(comment()).toHaveValue('')
  await selectFile('a.txt')
  await expect(comment()).toHaveValue('typed during the reload')

  // Also when the other file was left again before its comments were loaded.
  const releaseThreads = await holdBack('diffly:review:listThreads')
  await selectFile('b.txt')
  await releaseThreads.called()
  await selectFile('a.txt')
  await releaseThreads()
  await expect(comment()).toHaveValue('typed during the reload')

  // Neither closing the list nor another file takes text of the last moment away.
  await comment().fill('typed before the list was closed')
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  await expect(comment()).toHaveCount(0)
  await page.getByRole('button', { name: 'Comments', exact: true }).click()
  await expect(comment()).toHaveValue('typed before the list was closed')
  await comment().fill('typed during the reload')
  await selectFile('b.txt')
  await selectFile('a.txt')
  await expect(comment()).toHaveValue('typed during the reload')

  // Once it is sent, it does not come back.
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: 'Start thread', exact: true }).click()
  await expect(comment()).toHaveValue('')
  await reloadComparison()
  await expect(page.getByRole('region', { name: 'Review threads' }).getByText('typed during the reload')).toBeVisible()
  await expect(comment()).toHaveValue('')
})

test('opens the selected conflict as soon as the started one is resolved or reset', async () => {
  await createConflict(join(root, 'a.txt'), join(root, 'b.txt'), join(root, 'c.txt'))
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const viewer = page.locator('.merge-conflict-viewer')
  const shown = viewer.locator('header strong')
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()

  await selectFile('b.txt')
  await expect(shown).toHaveText('a.txt')
  await expect(viewer.getByText('Finish or reset this conflict to open b.txt')).toBeVisible()
  await viewer.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect(shown).toHaveText('b.txt')
  await expect(viewer.getByText('0 of 1 conflicts resolved')).toBeVisible()
  await expect.poll(unmergedFiles).toEqual(['b.txt', 'c.txt'])

  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await selectFile('c.txt')
  await expect(shown).toHaveText('b.txt')
  await viewer.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(shown).toHaveText('c.txt')
  await expect(viewer.getByText('0 of 1 conflicts resolved')).toBeVisible()
})

test('protects a resolution that is started while the previous one is still being saved', async () => {
  await createDeletedAndChangedConflict()
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const viewer = page.locator('.merge-conflict-viewer')
  const release = await holdBack('diffly:conflicts:resolve')
  await viewer.getByRole('button', { name: 'Keep Current', exact: true }).click()
  await release.called()
  // Changes made now would be lost once the file is staged.
  await expect(viewer).toHaveAttribute('inert')

  await selectFile('b.txt')
  await expect(viewer).not.toHaveAttribute('inert')
  await page.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await release()
  await expect(page.getByRole('treeitem', { name: /a.txt/ })).toHaveCount(0)
  await page.keyboard.press('F5')
  await expect(page.getByText(/started resolution/)).toBeVisible()
  await expect(viewer.getByText('1 of 1 conflicts resolved')).toBeVisible()
})

test('names the file when resolving fails after another conflict was opened', async () => {
  await createDeletedAndChangedConflict()
  await launchGitWorkspace()
  await selectFile('a.txt')
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  const viewer = page.locator('.merge-conflict-viewer')
  const release = await holdBack('diffly:conflicts:resolve')
  await viewer.getByRole('button', { name: 'Keep Current', exact: true }).click()
  await release.called()
  // Resolving expects the content that was opened.
  await writeFile(join(root, 'a.txt'), 'changed outside\n')
  await selectFile('b.txt')
  await expect(viewer.locator('header strong')).toHaveText('b.txt')
  await release()

  await expect(page.locator('.error-banner')).toContainText('a.txt: ')
  await expect(viewer.locator('.conflict-error')).toHaveCount(0)
  expect(await unmergedFiles()).toEqual(['a.txt', 'b.txt'])
  await selectFile('a.txt')
  await expect(page.locator('.error-banner')).toHaveCount(0)
})

for (const [name, prepare] of [
  ['an untracked binary file', async () => {
    await writeFile(join(root, 'a.bin'), Buffer.from([0, 1, 2, 0, 255, 0]))
  }],
  ['a renamed file', async () => {
    await writeFile(join(root, 'a.txt'), 'same\n')
    await git(['add', '.'])
    await git(['commit', '-m', 'base'])
    await git(['mv', 'a.txt', 'b.txt'])
  }],
] as const) {
  test(`ends loading when the only change is ${name}`, async () => {
    await prepare()
    await launchGitWorkspace()
    await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  })
}

test('keeps a staged and unstaged file in the Staged tab on reload', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await git(['add', '.'])
  await writeFile(join(root, 'c.txt'), 'changed again\n')
  await launchGitWorkspace()
  const staged = page.getByRole('group', { name: 'Git scope' }).getByRole('button', { name: /^Staged/ })
  await staged.click()
  await selectFile('c.txt')

  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')
  await expect(staged).toHaveAttribute('aria-pressed', 'true')
})

test('selects the next file on reload when the selected one has no changes any more', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await selectFile('b.txt')
  await git(['checkout', '--', 'b.txt'])

  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')
  await expect(page.getByRole('treeitem', { name: /b.txt/ })).toHaveCount(0)
})

test('ends loading after a reload when the selected file can no longer be shown as text', async () => {
  await writeFile(join(root, 'a.txt'), 'new file\n')
  await launchGitWorkspace()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await writeFile(join(root, 'a.txt'), Buffer.from([0, 1, 2, 0, 255, 0]))

  await reloadComparison()
  expect(await selectedPath()).toBe('a.txt')
  await expect(page.getByText('No text diff is available for this file.')).toBeVisible()
})

test('keeps the selected file of a commit on reload but not when it is opened again', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await git(['commit', '-am', 'change'])
  await writeFile(join(root, 'c.txt'), 'working tree\n')
  await launchGitWorkspace()
  await openLastCommit()
  await selectFile('c.txt')

  await reloadComparison()
  expect(await selectedPath()).toBe('c.txt')

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.getByRole('button', { name: 'Open diff', exact: true }).click()
  await expect.poll(selectedPath).toBe('a.txt')
})

test('ends loading, also after a reload, when the only patch cannot be read', async () => {
  await writeChangedFiles(['file.txt'])
  await launchGitWorkspace()
  await app.evaluate(({ ipcMain }) => {
    type Handler = (event: unknown, payload: unknown) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const create = handlers.get('diffly:createDiffSession')!
    handlers.set('diffly:createDiffSession', async (event, payload) => {
      const session = await create(event, payload) as { entries: Array<{ diffPatchText?: string | null; diffPatchCacheKey?: string | null }> }
      const diffPatchText = '--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-cut off\n'
      return { ...session, entries: session.entries.map((entry) => ({ ...entry, diffPatchText, diffPatchCacheKey: 'broken' })) }
    })
  })
  // The second reload changes nothing in the view.
  for (let count = 0; count < 2; count += 1) {
    await reloadComparison()
    await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
    await expect(page.locator('.directory-code-view-host').getByText('This diff could not be read.')).toBeVisible()
  }
})

test('stays on the start page when Back is pressed during a reload', async () => {
  await writeChangedFiles(['a.txt'])
  await launchGitWorkspace()
  const release = await holdBack('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await release.called()
  // The loading screen covers the button for the mouse only.
  await page.getByRole('button', { name: 'Back', exact: true }).press('Enter')
  const start = page.getByRole('region', { name: 'Compare setup' })
  await expect(start).toBeVisible()
  await release()
  await page.waitForTimeout(500)
  await expect(start).toBeVisible()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
})

test('shows only the changed line in the editor when Git converts line endings', async () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`)
  await writeFile(join(root, 'a.txt'), `${lines.join('\n')}\n`)
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  await git(['config', 'core.autocrlf', 'true'])
  lines[9] = 'changed'
  await writeFile(join(root, 'a.txt'), `${lines.join('\r\n')}\r\n`)

  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.locator('.workspace-editor')
  await expect(editor.getByText('changed', { exact: true })).toBeVisible()
  await expect(editor.locator('[data-content] [data-line-type="change-addition"]')).toHaveCount(1)
  await expect(editor.locator('[data-content] [data-line-type="change-deletion"]')).toHaveCount(1)
})

test('shows an accepted change of a long file while its colors are still on their way', async () => {
  const { ours, theirs } = await openLongConflict()
  const viewer = page.locator('.merge-conflict-viewer')
  const lines = viewer.locator('[data-content] > [data-line]')
  const accept = (side: string) => viewer.getByRole('button', { name: `Accept ${side} change`, exact: true }).first()
  const colored = lines.filter({ hasText: 'const value99 =' }).locator('[style]')
  await expect(lines.filter({ hasText: 'const value99 =' })).toBeVisible()
  await waitForHeldColors()
  await expect(colored).toHaveCount(0)
  await releaseColors()
  await expect(colored).not.toHaveCount(0)

  await accept('current').click()
  await expect(viewer.getByText('1 of 2 conflicts resolved')).toBeVisible()
  await expect(lines.filter({ hasText: 'theirs(100)' })).toHaveCount(0)
  await expect(lines.filter({ hasText: 'ours(100)' })).toBeVisible()
  await waitForHeldColors()
  // Known lines keep their colors meanwhile.
  await expect(colored).not.toHaveCount(0)

  // The answer for the first click comes after the second one.
  await accept('incoming').click()
  await expect(viewer.getByText('2 of 2 conflicts resolved')).toBeVisible()
  await waitForHeldColors(2)
  await expectNeverShown(['<<<<<<<', 'ours(2900)'], async () => {
    await releaseColors()
    await page.waitForTimeout(500)
  })
  await expect(lines.filter({ hasText: 'theirs(2900)' }).locator('[style]')).not.toHaveCount(0)

  // Reset brings both conflicts back, with the colors that are known.
  await viewer.getByRole('button', { name: 'Reset', exact: true }).click()
  await expect(viewer.getByText('0 of 2 conflicts resolved')).toBeVisible()
  await expect(lines.filter({ hasText: /ours\(100\)|theirs\(100\)/ })).toHaveCount(2)
  await expect(lines.filter({ hasText: 'ours(100)' }).locator('[style]')).not.toHaveCount(0)

  await accept('current').click()
  await accept('incoming').click()
  await viewer.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect.poll(unmergedFiles).toEqual(['b.ts'])
  expect(await readFile(join(root, 'a.ts'), 'utf8')).toBe(
    [...ours.slice(0, 2000), ...theirs.slice(2000)].join('\n'))
})

test('ignores late colors of a conflict that was left, and takes new ones after a theme switch', async () => {
  await openLongConflict()
  const viewer = page.locator('.merge-conflict-viewer')
  const styles = () => viewer.locator('[data-content] > [data-line]').first().locator('[style]')
    .evaluateAll((spans) => spans.map((span) => (span as HTMLElement).style.cssText))
  await waitForHeldColors()
  await selectFile('b.ts')
  await expect(viewer.locator('header strong')).toHaveText('b.ts')
  await expect(viewer.getByText('ours(100) // b.ts')).toBeVisible()
  await waitForHeldColors(2)
  await expectNeverShown(['// a.ts'], async () => {
    await releaseColors()
    await expect.poll(styles).not.toEqual([])
  })
  const before = await styles()

  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Appearance', exact: true }).click()
  await page.locator('.t3-theme-circle-button[aria-label$="for dark mode"][aria-pressed="false"]').first().click()
  await page.getByRole('button', { name: 'Close settings', exact: true }).click()
  await expect(viewer.getByText('ours(100) // b.ts')).toBeVisible()
  // The preview in the settings has asked for colors as well.
  await page.evaluate(() => { (window as unknown as { heldColors: unknown[] }).heldColors.length = 0 })
  await viewer.getByRole('button', { name: 'Reset', exact: true }).click()
  await waitForHeldColors()
  await expect(viewer.getByText('ours(100) // b.ts')).toBeVisible()
  // The colors of the old theme are not used again.
  expect(await styles()).toEqual([])
  await releaseColors()
  await expect.poll(styles).not.toEqual([])
  expect(await styles()).not.toEqual(before)
})

for (const failure of ['cannot be loaded', 'breaks'] as const) {
  test(`resolves a long conflict as plain text when the worker for the colors ${failure}`, async () => {
    const { ours, theirs } = await openLongConflict(failure)
    const viewer = page.locator('.merge-conflict-viewer')
    const incoming = viewer.getByRole('button', { name: 'Accept incoming change', exact: true })
    await expect(viewer.getByText('theirs(100)')).toBeVisible()
    await expect(incoming).toHaveCount(2)
    if (failure === 'breaks') {
      await waitForHeldColors()
      const failed = page.waitForEvent('console', (message) => /broken on purpose/.test(message.text()))
      await releaseColors()
      await failed
    }
    await incoming.first().click()
    await expect(viewer.getByText('ours(100)')).toHaveCount(0)
    await expect(viewer.getByText('theirs(100)')).toBeVisible()
    await expect(incoming).toHaveCount(1)
    await viewer.getByRole('button', { name: 'Accept current change', exact: true }).click()
    await viewer.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
    await expect.poll(unmergedFiles).toEqual(['b.ts'])
    expect(await readFile(join(root, 'a.ts'), 'utf8')).toBe(
      [...theirs.slice(0, 2000), ...ours.slice(2000)].join('\n'))
  })
}

test('keeps CRLF and a missing last line end when a long conflict is resolved', async () => {
  const { base, ours, theirs } = await openLongConflict('arrives', '\r\n')
  const viewer = page.locator('.merge-conflict-viewer')
  await viewer.getByRole('button', { name: 'Accept both', exact: true }).first().click()
  await waitForHeldColors()
  await releaseColors()
  await viewer.getByRole('button', { name: 'Accept current change', exact: true }).click()
  await viewer.getByRole('button', { name: 'Resolve & Stage', exact: true }).click()
  await expect.poll(unmergedFiles).toEqual(['b.ts'])
  expect(await readFile(join(root, 'a.ts'), 'utf8')).toBe(
    [...ours.slice(0, 100), theirs[99], ...base.slice(100, 2000), ...ours.slice(2000)].join('\r\n'))
})

/**
 * Opens a.ts, 3,000 lines with a conflict in the lines 100 and 2900. b.ts has one as well. The colors
 * from the worker wait for `releaseColors`.
 */
async function openLongConflict(outcome: 'arrives' | 'breaks' | 'cannot be loaded' = 'arrives', lineEnd = '\n') {
  const content = (name: string, side?: string) => Array.from({ length: 3000 }, (_, index) =>
    `const value${index + 1} = ${side && (index === 99 || index === 2899) ? side : 'call'}(${index + 1}) // ${name}`)
  const names = ['a.ts', 'b.ts']
  const write = async (side?: string) => {
    for (const name of names) await writeFile(join(root, name), content(name, side).join(lineEnd))
  }
  await git(['config', 'core.autocrlf', 'false'])
  await createConflictFrom(write)
  await launchGitWorkspace()
  await selectFile('a.ts')
  // Only the workers of the conflict view start after this.
  await page.evaluate((outcome) => {
    const answers: (() => void)[] = []
    const Original = window.Worker
    Object.assign(window, { heldColors: answers })
    window.Worker = class extends Original {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(outcome === 'cannot be loaded' ? 'missing-worker.js' : url, options)
      }
      override addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        super.addEventListener(type, (event) => {
          const answer = () => (listener as EventListener)(event)
          if (type !== 'message' || (event as MessageEvent<{ requestType: string }>).data.requestType !== 'diff') answer()
          else if (outcome === 'arrives') answers.push(answer)
          else answers.push(() => { this.dispatchEvent(new ErrorEvent('error', { message: 'broken on purpose' })) })
        })
      }
    }
  }, outcome)
  await page.getByRole('button', { name: 'Resolve', exact: true }).click()
  await expect(page.locator('.merge-conflict-viewer').getByText('0 of 2 conflicts resolved')).toBeVisible()
  return { base: content('a.ts'), ours: content('a.ts', 'ours'), theirs: content('a.ts', 'theirs') }
}

const waitForHeldColors = (count = 1) => page.waitForFunction(
  (count) => (window as unknown as { heldColors: unknown[] }).heldColors.length >= count, count)

const releaseColors = () => page.evaluate(() =>
  (window as unknown as { heldColors: (() => void)[] }).heldColors.splice(0).forEach((answer) => answer()))

/** Looks after every change of the conflict view, so that nothing can flash up in between. */
async function expectNeverShown(texts: string[], action: () => Promise<unknown>) {
  await page.evaluate((texts) => {
    const root = document.querySelector('.merge-conflict-host diffs-container')!.shadowRoot!
    const seen = new Set<string>()
    const look = () => { for (const text of texts) if (root.textContent!.includes(text)) seen.add(text) }
    look()
    new MutationObserver(look).observe(root, { childList: true, subtree: true, characterData: true })
    Object.assign(window, { seenTexts: seen })
  }, texts)
  await action()
  expect(await page.evaluate(() => [...(window as unknown as { seenTexts: Set<string> }).seenTexts])).toEqual([])
}

test('shows the same line again after the editor is closed', async () => {
  await writeLongFile()
  await launchGitWorkspace()
  await expect(page.locator('.directory-code-view-host').getByText('const value0 = 0 // new')).toBeVisible()
  const line = await scrollInto(page, 4000)

  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  await edit.click()
  await expect(page.getByRole('region', { name: /Editing/ })).toBeVisible()
  await edit.click()
  await expectTopLine(page, line)

  await edit.click()
  await leaveEditBeforeRefresh(app, page, line, 'git')
})

test('shows the same line again after Edit with an open comment box', async () => {
  await writeLongFile()
  await launchGitWorkspace()
  const review = page.getByRole('button', { name: 'Review', exact: true })
  await review.click()
  await scrollInto(page, 4000)
  const input = page.getByRole('textbox', { name: 'Comment', exact: true })
  const number = page.locator('.directory-code-view-host [data-column-number="503"]').last()
  await expect(async () => {
    await page.mouse.move(0, 0)
    await number.hover({ timeout: 2000 })
    await page.locator('[data-utility-button]').first().click({ timeout: 2000 })
    await expect(input).toBeVisible({ timeout: 1000 })
  }).toPass()
  await input.fill('draft')
  await review.click()
  await expect(review).toHaveAttribute('aria-pressed', 'false')
  const line = await scrollInto(page, 100)

  const edit = page.getByRole('button', { name: 'Edit', exact: true })
  await edit.click()
  await expect(page.getByRole('region', { name: /Editing/ })).toBeVisible()
  await edit.click()
  await expectTopLine(page, line)
})

test('keeps the line when the old diff is highlighted only after the refresh', async () => {
  await writeLongFile()
  await launchGitWorkspace()
  const highlighting = await holdHighlighting(page)
  await expect(page.locator('.directory-code-view-host').getByText('const value0 = 0 // new')).toBeVisible()
  const line = await scrollInto(page, 4000)

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await leaveEditBeforeRefresh(app, page, line, 'git', highlighting)
  // Pierre draws the old diff again until the new one is highlighted too. That must not move the view.
  await highlighting.releaseFirst()
  await highlighting.releaseAll()
  await expectTopLine(page, line)
})

test('keeps a file that was selected while the refresh after a save was running', async () => {
  await writeLongFile()
  await writeFile(join(root, 'other.txt'), 'other\n')
  await launchGitWorkspace()
  await selectFile('file.ts')
  await expect(page.locator('.directory-code-view-host').getByText('const value0 = 0 // new')).toBeVisible()
  const line = await scrollInto(page, 4000)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const { release } = await leaveEditWithoutRefresh(app, page, line)
  await selectFile('other.txt')
  await release('refresh')
  // Its response comes after the released one.
  await page.evaluate(() => window.diffly.loadSessionState())
  await release('load')
  await expect(page.locator('.directory-code-view-host').getByText('other', { exact: true })).toBeVisible()
  expect(await selectedPath()).toBe('other.txt')
})

test('stays at the same line when a change is staged and undone', async () => {
  await writeLongFile('first.ts')
  await writeLongFile('second.ts')
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await selectFile('second.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('second.ts')
  // All buttons of the file. How many of them are drawn depends on the place and the window.
  const changes = page.locator('diffs-container', { has: page.locator('[data-diffly-entry-path="second.ts"]') })
    .locator('button', { hasText: /^Stage change$/ })
  const staged = async () => [...(await git(['diff', '--cached', '-U0'])).stdout.matchAll(/^\+const value(\d+) /gm)].map((match) => Number(match[1]))
  const undo = page.getByRole('button', { name: 'Undo last change', exact: true })
  await expect(changes).toHaveCount(75)
  const line = await scrollInto(page, 4000)

  // Every 20th line is changed.
  const change = await clickChange(page, 'Stage change')
  await expect.poll(staged).toEqual([(change - 1) * 20])
  await expect(changes).toHaveCount(74)
  await expectTopLine(page, line)
  await undo.click()
  await expect(changes).toHaveCount(75)
  expect(await staged()).toEqual([])
  await expectTopLine(page, line)

  // The file on the screen does not have to be the selected one.
  await selectFile('first.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('first.ts')
  const other = await scrollInto(page, 16000)
  expect(other.file).toBe('second.ts')
  await expect(changes).toHaveCount(75)
  const otherChange = await clickChange(page, 'Stage change')
  await expect.poll(staged).toEqual([(otherChange - 1) * 20])
  await expect(changes).toHaveCount(74)
  await expectTopLine(page, other)
  expect(await selectedPath()).toBe('first.ts')
})

test('selects the next file when the only change of the selected one was staged', async () => {
  await writeChangedFiles(['a.txt', 'b.txt', 'c.txt'])
  await launchGitWorkspace()
  await page.getByRole('group', { name: 'Git scope' }).getByRole('button', { name: /^Unstaged/ }).click()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  const stage = page.getByRole('button', { name: 'Stage change', exact: true })
  await selectFile('b.txt')
  await expect(stage).toHaveCount(3)
  await stage.nth(1).click()
  await expect.poll(selectedPath).toBe('c.txt')
  await expect(stage).toHaveCount(2)
  await stage.nth(1).click()
  await expect.poll(selectedPath).toBe('a.txt')
})

test('keeps a file that was selected while the refresh after staging was running', async () => {
  await writeLongFile('first.ts')
  await writeLongFile('second.ts')
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await selectFile('first.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('first.ts')
  await expect(page.getByRole('button', { name: 'Stage change', exact: true }).first()).toBeVisible()
  await scrollInto(page, 4000)
  const refresh = await holdRefresh(app)
  await clickChange(page, 'Stage change')
  await expect.poll(refresh.waiting).toBe(1)
  await selectFile('second.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('second.ts')
  await refresh.release('refresh')
  // Its response comes after the released one.
  await page.evaluate(() => window.diffly.loadSessionState())
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toBeEnabled()
  // Its first line can be hidden by a fraction of a pixel.
  await expect.poll(async () => (await topLine(page))?.text).toMatch(/^const value[01] =/)
  expect((await topLine(page))?.file).toBe('second.ts')
  expect(await selectedPath()).toBe('second.ts')
})

test('stays at the same line on reload, also when a file above has grown', async () => {
  await writeLongFile('first.ts')
  await writeLongFile('second.ts')
  await launchGitWorkspace()
  await selectFile('second.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('second.ts')
  const line = await scrollInto(page, 4000)
  await reloadComparison()
  await expectTopLine(page, line)

  const first = join(root, 'first.ts')
  await writeFile(first, `${'grown\n'.repeat(300)}${await readFile(first, 'utf8')}`)
  await reloadComparison()
  await expectTopLine(page, line)
  expect(await selectedPath()).toBe('second.ts')

  // A file that is selected during the reload is shown from its start.
  const release = await holdBack('diffly:createDiffSession')
  await page.keyboard.press('F5')
  await release.called()
  await page.getByRole('treeitem', { name: /first.ts/ }).evaluate((row) => (row as HTMLElement).click())
  await expect.poll(selectedPath).toBe('first.ts')
  await release()
  await expect(page.locator('.compare-loading-overlay')).toHaveCount(0)
  await expect.poll(async () => (await topLine(page))?.text).toBe('grown')
  expect(await selectedPath()).toBe('first.ts')
})

for (const [place, height, names] of [
  ['above others', 1000, ['new-1.txt', 'new-2.txt', 'new-3.txt']],
  ['at the end', 700, ['new-1.txt']],
] as const) test(`stays at the same line of a long new file ${place} on reload`, async () => {
  await writeChangedFiles(['first.txt'])
  for (const name of names) await writeNewFile(name, 900)
  await launchGitWorkspace()
  // While the files load again, they are too short for this view to scroll past the first one.
  await setHeight(page, height)
  await selectFile('first.txt')
  await expect(page.locator('.directory-code-view-host').getByText('new-1.txt line 5', { exact: true })).toBeVisible()
  // Further down than the placeholder of the file is tall.
  const line = await scrollInto(page, 8000)
  expect(line.text).toMatch(/^new-1.txt line [4-8]\d\d$/)
  await reloadComparison()
  await expectTopLine(page, line)
  // The placeholders of the files below are gone again. They would push the lines away from their place.
  await expect(page.locator('.directory-code-view-host diffs-container')).toHaveCount(1)
  expect(await selectedPath()).toBe('first.txt')
})

test('stays at the same line when a new file among others is staged', async () => {
  const names = Array.from({ length: 8 }, (_, index) => `new-${index + 1}.txt`)
  await writeChangedFiles(['first.txt'])
  for (const name of names) await writeNewFile(name, 25)
  await launchGitWorkspace()
  await setHeight(page, 900)
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  await selectFile('new-6.txt')
  await expectFileStart(page, 'new-6.txt')
  const line = await scrollInto(page, -250)
  expect(line.file).toBe('new-5.txt')
  await clickChange(page, 'Stage change', 'new-6.txt')
  await expect.poll(async () => (await git(['diff', '--cached', '--name-only'])).stdout.trim()).toBe('new-6.txt')
  await expect(page.getByRole('button', { name: 'Undo last change', exact: true })).toBeVisible()
  await expectTopLine(page, line)
  expect(await selectedPath()).toBe('new-6.txt')
})

test('calculates the files exactly as high as they are drawn', async () => {
  const names = Array.from({ length: 8 }, (_, index) => `file-${index + 1}.txt`)
  await writeChangedFiles(names)
  await launchGitWorkspace()
  // Small enough that all are drawn. A wrong height of each one would add up and move the lines away from their place.
  await expect(page.locator('.directory-code-view-host diffs-container')).toHaveCount(names.length)
  await setHeight(page, 400)
  const difference = () => page.locator('.directory-code-view-host').evaluate((host) => {
    const files = [...host.querySelectorAll('diffs-container')].map((file) => file.getBoundingClientRect().height)
    // 8px above, between and below the files.
    return Math.round(host.scrollHeight - files.reduce((sum, height) => sum + height + 8, 8))
  })
  await expect.poll(difference).toBe(0)
})

test('stays at the same line when a commit is reloaded', async () => {
  const names = ['first.ts', 'second.ts', 'third.ts']
  for (const name of names) await writeLongFile(name)
  await git(['commit', '-am', 'change'])
  await writeFile(join(root, 'new.txt'), 'new\n')
  await launchGitWorkspace()
  await openLastCommit()
  await selectFile('second.ts')
  await expect.poll(async () => (await topLine(page))?.file).toBe('second.ts')
  const line = await scrollInto(page, 6000)
  await reloadComparison()
  await expectTopLine(page, line)
  expect(await selectedPath()).toBe('second.ts')
})

for (const selected of ['file-05.txt', 'file-10.txt']) test(`keeps ${selected} when the compare is reloaded while all files are collapsed`, async () => {
  const names = Array.from({ length: 20 }, (_, index) => `file-${String(index).padStart(2, '0')}.txt`)
  await writeChangedFiles(names)
  for (const name of names) await writeFile(join(root, name), Array.from({ length: 300 }, (_, line) => `${name} line ${line}\n`).join(''))
  await launchGitWorkspace()
  await setHeight(page, 700)
  await selectFile(selected)
  await expect.poll(async () => (await topLine(page))?.file).toBe(selected)
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  const header = page.locator(`.directory-code-view-host [data-diffly-entry-path="${selected}"]`)
  await expect(header).toHaveAttribute('aria-label', 'Expand file diff')
  await reloadComparison()
  await expect(header).toBeInViewport()
  await page.getByRole('button', { name: 'Expand all file diffs', exact: true }).click()
  await expect(header).toHaveAttribute('aria-label', 'Collapse file diff')
  await expect(header).toBeInViewport()
  expect(await selectedPath()).toBe(selected)
})

test('keeps the selected file in view when all files are collapsed', async () => {
  const names = Array.from({ length: 20 }, (_, index) => `file-${String(index).padStart(2, '0')}.txt`)
  await writeChangedFiles(names)
  for (const name of names.slice(0, 8)) await writeFile(join(root, name), Array.from({ length: 300 }, (_, line) => `${name} line ${line}\n`).join(''))
  await launchGitWorkspace()
  await setHeight(page, 700)
  await selectFile('file-05.txt')
  await expect.poll(async () => (await topLine(page))?.file).toBe('file-05.txt')
  await scrollInto(page, 3000)
  await page.getByRole('button', { name: 'Collapse all file diffs', exact: true }).click()
  const header = page.locator('.directory-code-view-host [data-diffly-entry-path="file-05.txt"]')
  await expect(header).toHaveAttribute('aria-label', 'Expand file diff')
  await expect(header).toBeInViewport()
  await page.getByRole('button', { name: 'Expand all file diffs', exact: true }).click()
  await expect.poll(async () => (await topLine(page))?.file).toBe('file-05.txt')
})

const writeNewFile = (name: string, length: number) =>
  writeFile(join(root, name), Array.from({ length }, (_, line) => `${name} line ${line}\n`).join(''))

/** Leaves the comparison and opens the last commit instead. */
async function openLastCommit() {
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.getByRole('button', { name: 'Advanced compare…' }).click()
  await page.locator('.repository-input-row input').fill(root)
  await page.locator('.repository-input-row input').press('Enter')
  await page.getByRole('radio', { name: 'Single commit' }).check()
  await page.getByRole('combobox', { name: 'Commit', exact: true }).fill('HEAD')
  await page.getByRole('combobox', { name: 'Commit', exact: true }).press('Escape')
  await page.getByRole('button', { name: 'Open diff', exact: true }).click()
}

/** A changed file that is much longer than the view. */
async function writeLongFile(name = 'file.ts') {
  const lines = Array.from({ length: 1500 }, (_, line) => `const value${line} = ${line}`)
  await writeFile(join(root, name), `${lines.join('\n')}\n`)
  await git(['add', name])
  await git(['commit', '-m', 'base'])
  await writeFile(join(root, name), `${lines.map((line, index) => index % 20 ? line : `${line} // new`).join('\n')}\n`)
}

async function createConflict(...paths: string[]) {
  await createConflictFrom(async (side) => {
    for (const path of paths) await writeFile(path, side === 'ours' ? 'current\n' : side === 'theirs' ? 'incoming\n' : 'base\n')
  })
}

async function createConflictFrom(write: (side?: 'ours' | 'theirs') => Promise<void>) {
  await write()
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  const mainBranch = (await git(['branch', '--show-current'])).stdout.trim()
  await git(['checkout', '-b', 'incoming'])
  await write('theirs')
  await git(['commit', '-am', 'incoming'])
  await git(['checkout', mainBranch])
  await write('ours')
  await git(['commit', '-am', 'current'])
  await git(['merge', 'incoming'], true)
}

/** a.txt is deleted on one side, so it can be resolved without starting a draft. */
async function createDeletedAndChangedConflict() {
  await createConflict(join(root, 'a.txt'), join(root, 'b.txt'))
  await git(['merge', '--abort'])
  await git(['checkout', 'incoming'])
  await git(['rm', 'a.txt'])
  await git(['commit', '-m', 'delete'])
  await git(['checkout', '-'])
  await git(['merge', 'incoming'], true)
}

async function unmergedFiles() {
  const names = (await git(['diff', '--name-only', '--diff-filter=U'])).stdout.trim()
  return names ? names.split('\n') : []
}

/** Makes calls of the channel wait until the returned function is called. */
async function holdBack(channel: string) {
  await app.evaluate(({ ipcMain }, name) => {
    type Handler = (...args: unknown[]) => unknown
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers
    const original = handlers.get(name)
    if (!original) throw new Error(`Unknown channel ${name}`)
    const held = { calls: 0, release: () => {} }
    const released = new Promise<void>((resolve) => { held.release = resolve })
    ;(globalThis as unknown as { held: typeof held }).held = held
    handlers.set(name, async (...args) => {
      held.calls += 1
      await released
      return original(...args)
    })
  }, channel)
  const calls = () => app.evaluate(() => (globalThis as unknown as { held: { calls: number } }).held.calls)
  return Object.assign(
    () => app.evaluate(() => (globalThis as unknown as { held: { release(): void } }).held.release()),
    { called: () => expect.poll(calls).toBeGreaterThan(0) },
  )
}

test('saves typed text after another program has staged the file', async () => {
  await writeChangedFiles(['package.json'])
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.locator('.workspace-editor [contenteditable="true"]').first().click()
  await page.keyboard.type('typed here')
  await git(['add', '.'])
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => readFile(join(root, 'package.json'), 'utf8')).toContain('typed here')
  expect((await git(['show', ':package.json'])).stdout).toBe('changed package.json\n')
})

const recoveryDialog = () => page.getByRole('dialog', { name: /unsaved document.*recovered/i })
const recoveryButton = (name: string) => recoveryDialog().getByRole('button', { name, exact: true })

test('restores unsaved text after a crash only in its own repository', async () => {
  const other = join(userData, 'other')
  await writeChangedFiles(['package.json'])
  await cp(root, other, { recursive: true })
  await writeFile(join(other, 'package.json'), 'own work of the other repository\n')
  await launchGitWorkspace()
  await typeAndCrash('typed here')

  await launchGitWorkspace(other)
  // The temporary folder of Windows has a short name, the app shows the real one.
  await expect(recoveryDialog()).toContainText(join(await realpath(root), 'package.json'))
  await expect(recoveryButton('Restore all')).toBeDisabled()
  await expect(recoveryButton('Review individually')).toBeDisabled()
  await recoveryButton('Later').click()
  await expect(recoveryDialog()).toHaveCount(0)
  await typeAndCrash('typed there')

  await launchGitWorkspace()
  await expect(recoveryDialog()).toHaveAccessibleName(/^2 /)
  await recoveryButton('Restore all').click()
  // The other one is still to be decided.
  await expect(recoveryDialog()).toHaveAccessibleName(/^1 /)
  await recoveryButton('Later').click()
  const editor = page.getByRole('region', { name: /Editing/ })
  await expect(editor.locator('[contenteditable="true"]').first()).toContainText('typed here')
  await editor.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => readFile(join(root, 'package.json'), 'utf8')).toContain('typed here')
  expect(await readFile(join(other, 'package.json'), 'utf8')).toBe('own work of the other repository\n')
  await expect.poll(async () => (await storedDrafts()).map((draft) => draft.contents.includes('typed there'))).toEqual([true])
})

test('keeps recovered text until it is saved as a copy or discarded', async () => {
  const other = join(userData, 'other')
  const copy = join(userData, 'copy.json')
  await writeChangedFiles(['package.json'])
  await cp(root, other, { recursive: true })
  await launchGitWorkspace(other)
  await typeAndCrash('typed there')
  await launchGitWorkspace()
  await recoveryButton('Later').click()
  await typeAndCrash('typed here')

  await launchGitWorkspace()
  await recoveryButton('Discard 1 that can be restored here').click()
  await expect(recoveryDialog()).toHaveAccessibleName(/^1 /)
  await expect(recoveryButton('Discard 1 from other comparisons')).toBeVisible()
  expect((await storedDrafts()).map((draft) => draft.contents.includes('typed there'))).toEqual([true])

  await answerSaveDialog(null)
  await recoveryButton('Save copies').click()
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { asked: boolean }).asked)).toBe(true)
  await expect(recoveryButton('Save copies')).toBeEnabled()
  await expect(recoveryDialog()).toHaveAccessibleName(/^1 /)

  await answerSaveDialog(copy)
  await recoveryButton('Save copies').click()
  await expect(recoveryDialog()).toHaveCount(0)
  expect(await readFile(copy, 'utf8')).toContain('typed there')
  expect(await storedDrafts()).toEqual([])
})

/** Null cancels. */
async function answerSaveDialog(path: string | null) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => {
      Object.assign(globalThis, { asked: true })
      return { canceled: path === null, filePath: path ?? '' }
    }
  }, path)
}

async function typeAndCrash(text: string) {
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.locator('.workspace-editor [contenteditable="true"]').first().click()
  await page.keyboard.type(text)
  // On a slow machine an earlier draft may hold only a part of the text.
  await expect.poll(async () => (await storedDrafts()).some((draft) => draft.contents.includes(text))).toBe(true)
  await crashApp(app, userData)
}

async function storedDrafts() {
  const drafts = join(userData, 'drafts')
  try {
    const manifest = JSON.parse(await readFile(join(drafts, 'manifest.json'), 'utf8')) as { drafts: { id: string }[] }
    return await Promise.all(manifest.drafts.map(async ({ id }) =>
      JSON.parse(await readFile(join(drafts, `${id}.draft`), 'utf8')) as { contents: string }))
  } catch {
    return []
  }
}

/** Opens a file whose lines 20 and 40 of 60 are changed. */
async function openReviewAtLine40() {
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`)
  await writeFile(join(root, 'file.txt'), lines.join('\n'))
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  lines[19] = 'changed 20'
  lines[39] = 'changed 40'
  await writeFile(join(root, 'file.txt'), lines.join('\n'))
  await launchGitWorkspace()
  await page.getByRole('button', { name: 'Review', exact: true }).click()
  return lines
}

/** On Windows a file cannot be written for a moment while Git reads it. */
const writeUnlocked = (path: string, text: string) => expect(() => writeFile(path, text)).toPass({ timeout: 5000 })

async function writeChangedFiles(names: string[]) {
  for (const name of names) await writeFile(join(root, name), `base ${name}\n`)
  await git(['add', '.'])
  await git(['commit', '-m', 'base'])
  for (const name of names) await writeFile(join(root, name), `changed ${name}\n`)
}

async function selectFile(name: string) {
  await page.getByRole('treeitem', { name: new RegExp(name) }).click()
  await expect.poll(selectedPath).toBe(name)
}

const reloadComparison = (reload?: () => Promise<unknown>) => reloadAndWait(page, reload)

async function launchGitWorkspace(repository = root) {
  const environment = { ...process.env }
  delete environment.ELECTRON_RUN_AS_NODE
  app = await electron.launch({
    args: electronArgs,
    env: {
      ...environment,
      DIFFLY_E2E_GIT: repository,
      DIFFLY_USER_DATA_DIR: userData,
    },
  })
  page = await app.firstWindow()
  await page.waitForFunction(() => (window as unknown as { __difflyE2E?: unknown }).__difflyE2E)
  await page.waitForFunction(() => {
    const state = (window as unknown as { __difflyE2E: { getState(): { screen: string; loading: boolean; directoryEntries: number } } }).__difflyE2E.getState()
    return state.screen === 'compare' && !state.loading && state.directoryEntries > 0
  })
}

async function git(args: string[], allowFailure = false) {
  try {
    return await execFileAsync('git', args, { cwd: root, windowsHide: true })
  } catch (error) {
    if (allowFailure && error && typeof error === 'object' && 'stdout' in error) {
      return { stdout: String(error.stdout), stderr: 'stderr' in error ? String(error.stderr) : '' }
    }
    throw error
  }
}

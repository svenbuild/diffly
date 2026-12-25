import { parseDiffFromFile, VirtualizedFileDiff } from '@pierre/diffs'
import { expect, it } from 'vitest'
import { installCurrentLinePosition } from './line-position'

const oldText = Array.from({ length: 200 }, (_, line) => `line ${line}\n`).join('')
const diffTo = (contents: string) => parseDiffFromFile(
  { name: 'a.txt', contents: oldText },
  { name: 'a.txt', contents },
)

it('finds a line in the current diff while an older one is still drawn', () => {
  const before = diffTo(oldText.replace('line 150\n', 'changed\n'))
  const after = diffTo(`added\n${oldText.replace('line 150\n', 'changed\n')}`)
  const position = (drawn: typeof before) => {
    const instance = new VirtualizedFileDiff({ expandUnchanged: true }, { type: 'advanced' } as never)
    instance.prepareCodeViewItem(after, 0)
    Object.assign(instance['hunksRenderer'], { renderCache: { diff: drawn } })
    const result = instance.getLinePosition(150, 'deletions')
    expect(instance['fileDiffCache']).toBe(drawn)
    return result
  }

  const expected = position(after)
  expect(position(before)).not.toEqual(expected)
  installCurrentLinePosition()
  expect(position(before)).toEqual(expected)
})

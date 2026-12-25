import { VirtualizedFileDiff } from '@pierre/diffs'

type GetLinePosition = VirtualizedFileDiff['getLinePosition']
type DrawnDiff = { diff?: VirtualizedFileDiff['fileDiff'] }

const originalGetLinePosition = VirtualizedFileDiff.prototype.getLinePosition

/**
 * Pierre looks a line up in the diff its worker highlighted last, but lays out the current one.
 * While both differ after a refresh, every redraw would move the view by the lines between them.
 */
export function installCurrentLinePosition() {
  VirtualizedFileDiff.prototype.getLinePosition = function (...args): ReturnType<GetLinePosition> {
    const renderer = this['hunksRenderer']
    const drawn = renderer['renderCache'] as DrawnDiff | undefined
    // An editor keeps its unsaved text only in the drawn diff.
    if (!drawn || !this.fileDiff || renderer['editSessionActive']) return originalGetLinePosition.apply(this, args)
    const { diff } = drawn
    drawn.diff = this.fileDiff
    try {
      return originalGetLinePosition.apply(this, args)
    } finally {
      drawn.diff = diff
    }
  }
}

import { File } from '@pierre/diffs'

type Row = Parameters<File<undefined>['fileRenderer']['renderPartialHTML']>[0][number]

/**
 * After lines were added or removed, the editor has drawn only the changed rows of a file. The library leaves the
 * rows below with their old text, and a click there would lead to another line. This moves them to their place.
 */
export class EditableFile extends File<undefined> {
  /** The lines whose rows the editor has already drawn for the change that is running. */
  private drawn: ReadonlyMap<number, unknown> = new Map()

  override updateRenderCache(...change: Parameters<File<undefined>['updateRenderCache']>) {
    if (change[2]?.lineCountChangeInFlight) this.drawn = change[0]
    super.updateRenderCache(...change)
  }

  override applyDocumentChange(...change: Parameters<File<undefined>['applyDocumentChange']>) {
    const before = this.rows()
    super.applyDocumentChange(...change)
    const [numbers, content] = this.code?.children ?? []
    if (!(numbers instanceof HTMLElement) || !(content instanceof HTMLElement)) return
    const { drawn } = this
    const rows = this.rows()
    const elements = [...content.children] as HTMLElement[]
    const oldLines = new Map(before.map((row, line) => [row, line]))
    // Between several cursors the library makes new rows without colors, although the old ones are still right.
    let dropped: Map<string, number[]> | null = null
    const next = rows.map((row, line) => {
      let oldLine = drawn.has(line) ? line : oldLines.get(row)
      if (oldLine === undefined) {
        dropped ??= droppedLines(before, rows, drawn, elements)
        oldLine = dropped.get(change[0].getLineText(line))?.pop()
        if (oldLine !== undefined) rows[line] = { ...before[oldLine]!, properties: (row as { properties: object }).properties } as Row
      }
      const moved = oldLine === undefined || (oldLine !== line && drawn.has(oldLine)) ? undefined : elements[oldLine]
      return moved ?? this.createRow(content, row)
    })
    // The empty line after a final line break only has a row once the editor has drawn one.
    const last = next.length
    if (change[0].lineCount > last && elements.length > before.length) {
      next.push(drawn.has(last) ? elements[last]! : this.createRow(content, { type: 'element', tagName: 'div', properties: { 'data-line-type': 'context' }, children: [{ type: 'element', tagName: 'br', properties: {}, children: [] }] }))
    }
    const kept = new Set(next)
    for (const element of elements) if (!kept.has(element)) element.remove()
    let place = content.firstElementChild
    next.forEach((element, line) => {
      if (element === place) place = place.nextElementSibling
      else content.insertBefore(element, place)
      if (element.dataset.line === String(line + 1)) return
      element.dataset.line = String(line + 1)
      element.dataset.lineIndex = String(line)
    })
    while (numbers.children.length > next.length) numbers.lastElementChild!.remove()
    while (numbers.children.length < next.length) {
      const line = numbers.children.length
      const number = numbers.lastElementChild!.cloneNode(true) as HTMLElement
      Object.assign(number.dataset, { columnNumber: String(line + 1), lineIndex: String(line) })
      number.querySelector('[data-line-number-content]')!.textContent = String(line + 1)
      numbers.append(number)
    }
    for (const column of [numbers, content]) column.style.gridRow = `span ${next.length}`
    this.lastRowCount = next.length
  }

  private rows() {
    return (this.fileRenderer as unknown as { renderCache?: { result?: { code: Row[] } } }).renderCache?.result?.code ?? []
  }

  private createRow(content: HTMLElement, row: Row) {
    content.insertAdjacentHTML('beforeend', this.fileRenderer.renderPartialHTML([row]))
    return content.lastElementChild as HTMLElement
  }
}

/** The old lines that got a new row although nothing changed in them, by their text. The first one is last. */
function droppedLines(before: Row[], after: Row[], drawn: ReadonlyMap<number, unknown>, elements: HTMLElement[]) {
  const reused = new Set(after)
  const lines = new Map<string, number[]>()
  for (let line = Math.min(before.length, elements.length) - 1; line >= 0; line -= 1) {
    if (drawn.has(line) || reused.has(before[line]!)) continue
    const text = elements[line]!.textContent ?? ''
    const same = lines.get(text)
    if (same) same.push(line)
    else lines.set(text, [line])
  }
  return lines
}

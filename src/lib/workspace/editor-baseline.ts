import type { TextDiffPayload } from '../types'

/**
 * The text that the editor compares with. With core.autocrlf Git stores LF while the file on
 * disk has CRLF. Its patch leaves that difference out, and so does the editor.
 */
export function editorBaseline(text: TextDiffPayload, contents: string, isWorktree: boolean) {
  const { leftText, patchText } = text
  const converted = isWorktree && patchText && !patchText.includes('\r') &&
    contents.includes('\r\n') && !/(?<!\r)\n/.test(contents) && !leftText.includes('\r')
  return converted ? leftText.replaceAll('\n', '\r\n') : leftText
}

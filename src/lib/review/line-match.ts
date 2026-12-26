export const CONTEXT_LINES = 3

/** Enough to tell lines apart. A file with one huge line must still fit into the storage. */
export const cutLine = (line: string) => line.slice(0, 200).trimEnd()

/** Whether these lines start at the line `first`. Lines that are not known are null. */
export function linesMatch(lines: (string | null)[], first: number, textOf: (line: number) => string | undefined) {
  return lines.every((text, index) => text === null || textOf(first + index) === text)
}

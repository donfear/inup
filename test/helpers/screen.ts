import xterm, { type Terminal } from '@xterm/headless'

export interface Screen {
  text: string[]
  /** The character in each cell, by row. The second half of a wide one is empty. */
  cells: string[][]
  /** One character per cell: `#` with a background color, `.` with the terminal's own. */
  backgrounds: string[]
  scrolledLines: number
}

/** What a terminal of this size shows after `output`. */
export async function screenOf(output: string, columns: number, rows: number): Promise<Screen> {
  const terminal: Terminal = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true })
  await new Promise<void>((resolve) => terminal.write(output.replace(/\r?\n/g, '\r\n'), resolve))
  const { active } = terminal.buffer
  const text: string[] = []
  const cells: string[][] = []
  const backgrounds: string[] = []
  for (let y = 0; y < rows; y++) {
    const line = active.getLine(active.baseY + y)
    text.push(line?.translateToString(true) ?? '')
    const row = Array.from({ length: columns }, (_, x) => line?.getCell(x))
    cells.push(row.map((cell) => cell?.getChars() ?? ''))
    backgrounds.push(row.map((cell) => (cell?.isBgDefault() ? '.' : '#')).join(''))
  }
  return { text, cells, backgrounds, scrolledLines: active.baseY }
}

/** Reads inup's picker off the screen, the way a person would. Uses nothing from src/. */

export const COLUMNS = ['current', 'range', 'latest'] as const
export type Choice = (typeof COLUMNS)[number]

export interface PickerRow {
  /** Line on the screen, counted from 0. */
  y: number
  name: string
  /** The name was too long for its column and is cut in the middle. */
  cut: boolean
  focused: boolean
  chosen: Choice | null
  current: string
  range: string | null
  latest: string | null
  /** Without the brackets: `HIGH`, `DEPR`, `D`, … */
  badges: string[]
  /** Where the dots of current, range and latest are. */
  dots: (number | null)[]
}

export type View = 'list' | 'modal' | 'confirm' | 'prompt' | 'empty' | 'other'

export interface Picker {
  view: View
  rows: PickerRow[]
  status: string
  /** `Showing 1-17 of 40`, or `1-17 of 40` in a narrow window: how many rows the list has, scrolled-off ones included. */
  total: number | null
  first: number | null
  last: number | null
  /** `3 selected`, 0 when it says nothing. */
  selected: number
  loading: string | null
  search: string | null
  audit: string | null
}

/** Whether a name on the screen, cut in the middle or not, stands for `full`. */
export function standsFor(shown: string, full: string): boolean {
  const [head, tail] = shown.split(/\.\.\.|…/)
  if (tail === undefined) return shown === full
  return full.length > head.length + tail.length && full.startsWith(head) && full.endsWith(tail)
}

/** The room an empty column takes. Nothing else on a row leaves this many blanks. */
const EMPTY_COLUMN = 10

export function parseRow(line: string, y: number): PickerRow | null {
  const cells = [...line.matchAll(/([●○])(?: ([^\s●○]+))?/g)]
  const start = cells[0]?.index
  const label = /^(❯| ) (\S+)[ -]*((?:\[[A-Z]+\] ?)*)$/.exec(line.slice(0, start).trimEnd())
  if (start === undefined || !label) return null
  const [, cursor, name, badges] = label
  const shown: Partial<Record<Choice, { version: string; dot: number; filled: boolean }>> = {}
  for (const [index, cell] of cells.entries()) {
    const blank = /\s*$/.exec(line.slice(0, cell.index))?.[0].length ?? 0
    const column =
      index === 0 ? 'current' : index === 2 || blank >= EMPTY_COLUMN ? 'latest' : 'range'
    shown[column] = { version: cell[2] ?? '', dot: cell.index, filled: cell[1] === '●' }
  }
  const chosen = COLUMNS.filter((column) => shown[column]?.filled)
  return {
    y,
    name,
    cut: name.includes('...') || name.includes('…'),
    focused: cursor === '❯',
    chosen: chosen.length === 1 ? chosen[0] : null,
    current: shown.current?.version ?? '',
    range: shown.range?.version ?? null,
    latest: shown.latest?.version ?? null,
    badges: [...badges.matchAll(/\[([A-Z]+)\]/g)].map((badge) => badge[1]),
    dots: COLUMNS.map((column) => shown[column]?.dot ?? null),
  }
}

/** What the screen shows. `alternate` is whether the program is in full-screen mode. */
export function readPicker(lines: string[], alternate: boolean): Picker {
  const text = lines.join('\n')
  const rows = lines.map(parseRow).filter((row) => row !== null)
  const status =
    lines.find((line) =>
      /^ {2}(Showing|No matches|Scanning|Reading|all \d|\d+-\d+ of \d)/.test(line)
    ) ?? ''
  const shown = /^ {2}(?:Showing )?(?:all (\d+)|(\d+)-(\d+) of (\d+))/.exec(status)
  const all = shown?.[1] === undefined ? null : Number(shown[1])

  let view: View = 'other'
  if (alternate) {
    if (/^\s*╭─/m.test(text)) view = 'modal'
    else if (/^ {2}inup/.test(lines[0])) view = 'list'
    else if (text.trim() === '') view = 'empty'
  } else if (/Press Enter\/Y to proceed/.test(text)) {
    view = 'confirm'
  } else if (/\[y\/N\]/.test(text)) {
    view = 'prompt'
  }

  return {
    view,
    rows: view === 'list' ? rows : [],
    status: status.trim(),
    total: all ?? (shown ? Number(shown[4]) : null),
    first: all === null ? (shown ? Number(shown[2]) : null) : Math.min(1, all),
    last: all ?? (shown ? Number(shown[3]) : null),
    selected: Number(/(\d+) selected/.exec(status)?.[1] ?? 0),
    loading: lines.find((line) => /Loading packages|Scanning for|Reading dep/.test(line)) ?? null,
    search: /^ {2}Search: (.*?)(?:█| \(press)/m.exec(text)?.[1] ?? null,
    audit: /Audit (?:\d+\/\d+|failed|off)/.exec(status)?.[0] ?? null,
  }
}

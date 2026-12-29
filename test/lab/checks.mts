import semver from 'semver'
import type { LabApp } from './app.mts'
import { COLUMNS, type PickerRow, readPicker, standsFor } from './picker.mts'
import type { DependencyType, ExpectedRow } from './presets.mts'
import type { LabTerminal, Paint, Run } from './terminal.mts'

/** Something a user would call broken. `check` names the rule, so equal findings can be grouped. */
export interface Finding {
  check: string
  detail: string
  /** The screen it was seen on. */
  screen?: string
}

const TYPE_BADGES: Record<string, string> = {
  devDependencies: 'D',
  peerDependencies: 'P',
  optionalDependencies: 'O',
}
/** Badges that say which row it is. All others are marks: they say something about the package. */
const isMark = (badge: string) => !['C', 'D', 'P', 'O'].includes(badge)

/** Scoped packages first, then by name: the order the docs promise. */
export function compareNames(a: string, b: string): number {
  return Number(b.startsWith('@')) - Number(a.startsWith('@')) || a.localeCompare(b, 'en')
}

const JUNK = /\bundefined\b|\bNaN\b|\[object Object\]|\(node:\d+\)|^\s+at .+:\d+:\d+|\ufffd/m

export interface Frame {
  lines: string[]
  alternate: boolean
  styled?: Run[][]
  grid?: string[][]
}

export const frameOf = (terminal: LabTerminal): Frame => ({
  lines: terminal.lines(),
  alternate: terminal.alternate,
  styled: terminal.styled(),
  grid: terminal.grid(),
})

/** Rules every frame has to keep, whatever is on it. */
export function checkFrame({ lines, alternate, styled = [], grid = [] }: Frame): Finding[] {
  const findings: Finding[] = []
  const report = (check: string, detail: string) => findings.push({ check, detail })
  const picker = readPicker(lines, alternate)

  const junk = JUNK.exec(lines.join('\n'))
  if (junk) report('junk-text', `"${junk[0].trim()}" on the screen`)
  if (alternate && picker.view === 'empty') report('blank-screen', 'nothing on the screen')
  if (alternate && picker.view === 'other') report('lost-header', `first line: "${lines[0]}"`)

  for (const [y, runs] of styled.entries()) {
    const hidden = runs.find((run) => run.text.trim() && run.fg !== null && run.fg === run.bg)
    if (hidden)
      report(
        'invisible-text',
        `line ${y + 1}: "${hidden.text.trim()}" is ${hidden.fg} on ${hidden.bg}`
      )
  }

  if (picker.view === 'list') findings.push(...checkListFrame(picker, grid[0]?.length))
  if (picker.view === 'modal') findings.push(...checkBox(grid))
  return findings
}

/** Below this many columns the list drops what doesn't fit on the right, the ● with it. */
const FULL_ROW = 60

function checkListFrame(picker: ReturnType<typeof readPicker>, columns = FULL_ROW): Finding[] {
  const findings: Finding[] = []
  const report = (check: string, detail: string) => findings.push({ check, detail })
  const { rows, total, first, last } = picker

  const focused = rows.filter((row) => row.focused)
  if (rows.length > 0 && focused.length !== 1) {
    report('cursor', `${focused.length} rows have the cursor instead of one`)
  }
  if (total !== null && first !== null && last !== null) {
    const claimed = total === 0 ? 0 : last - first + 1
    if (claimed !== rows.length) {
      report('row-count', `"${picker.status}" but ${rows.length} rows are on the screen`)
    }
  }
  for (const row of rows) {
    if (row.chosen === null && columns >= FULL_ROW)
      report('selection-dots', `${row.name} does not have exactly one ●`)
  }
  for (const [index, column] of COLUMNS.entries()) {
    const places = new Set(rows.flatMap((row) => row.dots[index] ?? []))
    if (places.size > 1)
      report('column-alignment', `${column} is at columns ${[...places].join(', ')}`)
  }
  for (const [index, row] of rows.entries()) {
    const above = rows[index - 1]
    if (!above) continue
    if (row.y !== above.y + 1) report('gap', `a gap between ${above.name} and ${row.name}`)
    if (!above.cut && !row.cut && compareNames(above.name, row.name) > 0) {
      report('order', `${above.name} is listed above ${row.name}`)
    }
  }
  return findings
}

/** A box is drawn whole: all corners, and a right edge that is a straight line. */
function checkBox(grid: string[][]): Finding[] {
  const top = grid.findIndex((cells) => cells.includes('╭'))
  if (top === -1) return []
  const bottom = grid.findIndex((cells) => cells.includes('╰'))
  if (bottom === -1) return [{ check: 'box-cut-off', detail: 'the box has no bottom edge' }]
  const edge = grid[top].lastIndexOf('╮')
  for (const cells of grid.slice(top, bottom + 1)) {
    const beyond = cells.slice(edge + 1).some((cell) => cell.trim())
    if (!'╮│┤╯'.includes(cells[edge] || ' ') || beyond) {
      return [{ check: 'box-crooked', detail: `right edge broken: "${cells.join('').trim()}"` }]
    }
  }
  return []
}

/**
 * Draws the same view from scratch and compares. Normal updates only touch what changed, so any
 * difference is something an update forgot, or painted wrong. Nothing else may be going on.
 */
export async function checkRedraw(terminal: LabTerminal): Promise<Finding[]> {
  const before = terminal.styled()
  const text = terminal.lines().join('\n')
  // The panel shows live timings, and the hint is shown once by design.
  if (!terminal.alternate || /Performance|Nothing selected/.test(text)) return []
  const drawn = terminal.paints.length
  await terminal.redraw()
  if (terminal.exit || terminal.paints.length === drawn) return []
  const after = terminal.styled()
  const y = before.findIndex((row, index) => JSON.stringify(row) !== JSON.stringify(after[index]))
  if (y === -1) return []
  const [was, is] = [before[y], after[y]].map((runs) => runs.map((run) => run.text).join(''))
  if (was !== is) {
    return [
      {
        check: 'stale-text',
        detail: `line ${y + 1} read "${was.trimEnd()}", redrawn it is "${is.trimEnd()}"`,
      },
    ]
  }
  const run = before[y].find(
    (one, index) => JSON.stringify(one) !== JSON.stringify(after[y][index])
  )
  const other = after[y].find((one) => run !== undefined && one.x + one.text.length > run.x)
  return [
    {
      check: 'stale-color',
      detail: `line ${y + 1}, column ${(run?.x ?? 0) + 1}: ${run?.fg}/${run?.bg}, redrawn ${other?.fg}/${other?.bg}`,
    },
  ]
}

/** How a row is told apart from the others on the screen. */
export const rowKey = (name: string, current: string, badges: string[]) =>
  `${name} ${current}${['C', 'D', 'P', 'O'].filter((badge) => badges.includes(badge)).join('')}`

const badgesOf = (row: ExpectedRow) =>
  [...row.marks, TYPE_BADGES[row.type], row.catalog && 'C'].filter((badge) => badge !== undefined)
const expectedKey = (row: ExpectedRow) => rowKey(row.name, row.spec, badgesOf(row))

/** An expected row as `parseRow` would read it. */
export const rowFor = (row: ExpectedRow): PickerRow => ({
  ...{ name: row.name, current: row.spec, range: row.range, latest: row.latest },
  ...{ badges: badgesOf(row), chosen: 'current', focused: false, cut: false, y: 0, dots: [] },
})

/** Pages through the whole list, like a user would, and returns every row in order. */
export async function readWholeList(app: LabApp): Promise<PickerRow[]> {
  await app.terminal.press('home')
  const rows: PickerRow[] = []
  for (;;) {
    const picker = app.picker()
    const seen = rows.length
    rows.push(...picker.rows.slice(Math.max(0, seen - (picker.first ?? 1) + 1)))
    if (picker.last === picker.total || rows.length === seen) break
    await app.terminal.press('pagedown')
  }
  await app.terminal.press('home')
  return rows
}

/** Nothing lost, nothing extra, every version right, everything in order. */
export function checkRows(rows: PickerRow[], expected: ExpectedRow[]): Finding[] {
  const findings: Finding[] = []
  const report = (check: string, detail: string) => findings.push({ check, detail })
  const wanted = new Map(expected.map((row) => [expectedKey(row), row]))
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const above = rows[index - 1]
    if (above && !above.cut && !row.cut && compareNames(above.name, row.name) > 0) {
      report('order', `${above.name} is listed above ${row.name}`)
    }
    const exact = rowKey(row.name, row.current, row.badges)
    const key = wanted.has(exact) ? exact : findCut(row, wanted)
    const match = key === undefined ? undefined : wanted.get(key)
    if (key === undefined || !match) {
      report('unexpected-row', `${row.name} ${row.current} should not be listed`)
      continue
    }
    if (seen.has(key)) report('duplicate-row', `${key} is listed twice`)
    seen.add(key)
    for (const column of ['range', 'latest'] as const) {
      const [shown, right] = [row[column], match[column]]
      if (shown?.includes('...') || shown?.includes('…')) continue
      if (shown !== right) {
        report(
          'wrong-version',
          `${key}: ${column} is ${shown ?? 'empty'}, expected ${right ?? 'empty'}`
        )
      }
    }
    const [marks, right] = [row.badges.filter(isMark), match.marks].map((all) => all.join(' '))
    if (marks !== right) {
      report('wrong-badge', `${key} is marked "${marks}", expected "${right}"`)
    }
  }
  for (const key of wanted.keys()) if (!seen.has(key)) report('lost-row', `${key} is not listed`)
  return findings
}

/** One version that an upgrade writes. */
export interface Change {
  file: string
  type: DependencyType | 'catalog'
  /** The name of the catalog, for a version that is kept in one. */
  catalog?: string
  name: string
  from: string
  to: string
}

/**
 * The lines the confirmation has to have: one for a package while all of it gets the same, otherwise
 * one for each of its rows in the list, with the declared version and the place it is declared in.
 */
export function confirmationOf(changes: Change[]): string[] {
  return [...Map.groupBy(changes, ({ name }) => name).values()].flatMap((all) => {
    const several = new Set(all.map(({ from, to }) => [to, ...kindOf(from, to)].join())).size > 1
    const rows = Map.groupBy(all, ({ from, type, catalog }) =>
      several ? [from, type, catalog].join() : ''
    )
    return [...rows.values()].map((row) => {
      const [{ name, from, to, type, catalog }] = row
      const place = {
        ...{ dependencies: '', devDependencies: 'dev', peerDependencies: 'peer' },
        ...{ optionalDependencies: 'optional' },
        catalog: catalog === 'default' ? 'catalog' : `catalog:${catalog}`,
      }[type]
      const notes = [...kindOf(from, to), several && place].filter(Boolean).join(', ')
      const instances = row.length > 1 ? ` (${row.length} instances)` : ''
      return `${name} ${several ? `${from} ` : ''}→ ${to} (${notes})${instances}`
    })
  })
}

/** Whether the declared range allows the version, and whether it is one that may break something. */
function kindOf(from: string, to: string): string[] {
  const [installed, version] = [from, to].map((one) => one.replace(/^\D+/, ''))
  const allows = (range: string) => semver.satisfies(version, range, { includePrerelease: true })
  // A pin is offered what a caret would allow.
  const kind = allows(from.startsWith('~') ? `~${installed}` : `^${installed}`) ? 'range' : 'latest'
  return allows(`^${installed}`) ? [kind] : [kind, 'major']
}

/** The question before anything is written has to be about exactly `changes`. */
export function checkConfirmation(text: string, changes: Change[]): Finding[] {
  // With N there is more than one, and the last one counts.
  const last = text.slice(Math.max(0, text.lastIndexOf('Upgrade Summary')))
  const [, count = '0', list = ''] =
    /Ready to upgrade (\d+) package\(s\):\n(.*?)\n(?=\n|Press )/s.exec(last) ?? []
  // A long line continues on the next one.
  const plain = (line: string) => line.replace(/\s+/g, '')
  const listed = list.split(/^ *• /m).slice(1)
  const right = confirmationOf(changes)
  const [is, expected] = [listed.map(plain), right.map(plain)]
  const files = Map.groupBy(new Set(changes.map(({ file }) => file)), (file) =>
    file.slice(file.lastIndexOf('/') + 1)
  )
  const modified = [...files].map(([name, all]) => `${all.length} ${name}`).sort()
  const said = [...last.matchAll(/^(\d+ \S+) file\(s\) will be modified/gm)].map(([, one]) => one)
  const packages = new Set(changes.map(({ name }) => name)).size
  return [
    ...listed
      .filter((_, index) => !expected.includes(is[index]))
      .map((line) => `asks about "${line.trim()}", which was not picked`),
    ...right
      .filter((_, index) => !is.includes(expected[index]))
      .map((line) => `does not ask about "${line}"`),
    ...(is.length > new Set(is).size ? ['asks about something twice'] : []),
    ...(Number(count) === packages ? [] : [`counts ${count} packages, ${packages} were picked`]),
    ...(`${said.sort()}` === `${modified}`
      ? []
      : [`says that it modifies ${said.join(' and ')}, it is ${modified.join(' and ')}`]),
  ].map((detail) => ({ check: 'wrong-confirmation', detail }))
}

/** However low the window: the question begins on the screen, or says how long the list is. */
export function checkQuestionShown(screen: string[]): Finding[] {
  const text = screen.join(' ').replace(/\s+/g, ' ')
  if (/Ready to upgrade|package\(s\) in all/.test(text)) return []
  const detail = 'the top of the question has scrolled away, and nothing says so'
  return [{ check: 'wrong-confirmation', detail }]
}

/** What inup says about an upgrade: the confirmation, when there was one, and the last line. */
export function checkAnnounced(text: string, changes: Change[], confirmed: boolean): Finding[] {
  const findings = confirmed ? checkConfirmation(text, changes) : []
  const packages = new Set(changes.map(({ name }) => name)).size
  const counted = Number(/Successfully upgraded (\d+) package/.exec(text)?.[1] ?? 0)
  if (counted !== packages) {
    const detail = `says that it upgraded ${counted} packages, it was ${packages}`
    findings.push({ check: 'wrong-message', detail })
  }
  return findings
}

/** The expected row that one with a name or a version cut in the middle stands for. */
function findCut(row: PickerRow, wanted: Map<string, ExpectedRow>): string | undefined {
  return [...wanted].find(
    ([key, one]) =>
      standsFor(row.name, one.name) &&
      standsFor(row.current, one.spec) &&
      key === rowKey(one.name, one.spec, row.badges)
  )?.[0]
}

/** What went wrong between launch and rest: flashes, rows that vanish, a frozen screen. */
export function checkLoading(paints: Paint[]): Finding[] {
  const findings: Finding[] = []
  const report = (check: string, detail: string) => findings.push({ check, detail })
  const open = paints.findIndex((paint) => paint.alternate && paint.lines[0]?.startsWith('  inup'))
  const frames = open === -1 ? [] : paints.slice(open)
  let total = 0
  for (const frame of frames) {
    const picker = readPicker(frame.lines, frame.alternate)
    const at = `${Math.round(frame.at)} ms`
    if (picker.view === 'empty') report('blank-frame', `the screen went blank at ${at}`)
    if (picker.view !== 'list' || picker.total === null) continue
    if (picker.total < total)
      report('rows-vanished', `${total} rows became ${picker.total} at ${at}`)
    total = picker.total
    for (const finding of checkFrame(frame)) {
      report(finding.check, `${finding.detail} (while loading, at ${at})`)
    }
  }
  const erased = frames.slice(1).filter((frame) => frame.clears > 0).length
  if (erased > 0) report('flicker', `the whole screen was erased ${erased} times while loading`)
  return findings
}

/** The terminal has to come back the way it was. */
export function checkExit(terminal: LabTerminal, exitCode: number): Finding[] {
  const findings: Finding[] = []
  const report = (check: string, detail: string) => findings.push({ check, detail })
  const { exit } = terminal
  if (!exit) return [{ check: 'exit', detail: 'still running' }]
  if (exit.exitCode !== exitCode) {
    report('exit', `ended with ${exit.signal ?? exit.exitCode}, expected ${exitCode}`)
  }
  if (!exit.terminalRestored) report('terminal-left-raw', 'raw mode or echo was not put back')
  if (!terminal.cursorVisible) report('cursor-left-hidden', 'the cursor is still hidden')
  if (terminal.alternate) report('left-on-alternate-screen', 'did not return to the normal screen')
  if (terminal.leavesColor) report('color-left-on', 'text printed next would be colored')
  return findings
}

/** A connection to somewhere else is a gap in the lab, or something new in inup. */
export const checkOutside = (app: LabApp): Finding[] =>
  app.outside().map((host) => ({ check: 'left-the-machine', detail: `inup connected to ${host}` }))

export function checkProtocol(terminal: LabTerminal): Finding[] {
  return [...terminal.protocolIssues].map((detail) => ({ check: 'protocol', detail }))
}

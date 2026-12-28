import { describe, expect, it } from 'vitest'
import { checkAnnounced, checkFrame, checkLoading, checkRows } from '../../lab/checks.mts'
import { parseRow, readPicker } from '../../lab/picker.mts'
import type { ExpectedRow } from '../../lab/presets.mts'
import type { Paint } from '../../lab/terminal.mts'

// The lab finds nothing wrong with a picker that works, so these screens are broken by hand: a
// check that stays silent on them would stay silent on the real thing too.

const LIST = [
  '  inup (npm) - Deps, Dev, Peer, Optional',
  '',
  '  ↑/↓ Move  ←/→ Select  q Quit  ? Help',
  '  Showing all 3 packages  Enter Confirm  1 selected  Audit 3/3',
  '',
  '❯ @acme/tool ------------ [HIGH][D]   ● ^1.0.0 ---------   ○ ^1.2.0 ---------   ○ ^2.0.0 ----',
  '  alpha ---------------------------   ○ ^1.0.0 ---------   ● ^1.2.0 ---------',
  '  beta ----------------------------   ● ^1.0.0 ---------                        ○ ^2.0.0 ----',
]
const BOX = [
  '  inup',
  '',
  '  ? / Esc Close',
  '',
  '  ╭────────╮',
  '  │ Title  │',
  '  ├────────┤',
  '  │ text   │',
  '  ╰────────╯',
]

const inspect = (lines: string[]) =>
  checkFrame({ lines, alternate: true, grid: lines.map((line) => [...line.padEnd(120)]) }).map(
    (finding) => finding.check
  )
const edit = (lines: string[], y: number, from: string, to: string) =>
  lines.map((line, index) => (index === y ? line.replace(from, to) : line))

it('expects no ● where a window under 60 columns cuts off its column', () => {
  const narrow = edit(LIST, 6, '●', '○').map((line) => line.slice(0, 50))
  const check = (lines: string[], columns: number) =>
    checkFrame({
      lines,
      alternate: true,
      grid: lines.map((line) => [...line.padEnd(columns)]),
    }).map((finding) => finding.check)
  expect(check(narrow, 50)).not.toContain('selection-dots')
  expect(check(narrow, 60)).toContain('selection-dots')
})

describe('reading the picker off the screen', () => {
  it('reads every part of a row, whichever columns are empty', () => {
    expect(LIST.slice(5).map(parseRow)).toMatchObject([
      {
        name: '@acme/tool',
        focused: true,
        badges: ['HIGH', 'D'],
        chosen: 'current',
        current: '^1.0.0',
        range: '^1.2.0',
        latest: '^2.0.0',
      },
      { name: 'alpha', focused: false, badges: [], chosen: 'range', latest: null },
      { name: 'beta', chosen: 'current', range: null, latest: '^2.0.0' },
    ])
  })

  it('reads the status line, in the short form of a narrow window too', () => {
    expect(readPicker(LIST, true)).toMatchObject({
      view: 'list',
      total: 3,
      first: 1,
      last: 3,
      selected: 1,
      audit: 'Audit 3/3',
      loading: null,
    })
    const narrow = edit(LIST, 3, LIST[3], '  4-6 of 40  2 selected')
    expect(readPicker(narrow, true)).toMatchObject({ first: 4, last: 6, total: 40, selected: 2 })
  })
})

describe('checkFrame', () => {
  it('has nothing to say about a good list or a good box', () => {
    expect(inspect(LIST)).toEqual([])
    expect(inspect(BOX)).toEqual([])
  })

  it.each([
    ['a lost row', LIST.slice(0, -1), 'row-count'],
    ['two cursors', edit(LIST, 6, '  alpha', '❯ alpha'), 'cursor'],
    ['no cursor', edit(LIST, 5, '❯', ' '), 'cursor'],
    ['two choices on a row', edit(LIST, 6, '○', '●'), 'selection-dots'],
    ['no choice on a row', edit(LIST, 7, '●', '○'), 'selection-dots'],
    ['rows in the wrong order', [...LIST.slice(0, 6), LIST[7], LIST[6]], 'order'],
    ['a gap between rows', [...LIST.slice(0, 7), '', LIST[7]], 'gap'],
    ['a column out of line', edit(LIST, 6, 'alpha ---', 'alpha --'), 'column-alignment'],
    ['a value that was never filled in', edit(LIST, 6, '^1.2.0', 'undefined'), 'junk-text'],
    ['a stack trace', [...LIST, '    at render (/x/dist/ui.js:10:5)'], 'junk-text'],
    ['a blank screen', LIST.map(() => ''), 'blank-screen'],
    ['a missing first line', LIST.slice(1), 'lost-header'],
    ['a box without a bottom', BOX.slice(0, -1), 'box-cut-off'],
    [
      'a row that sticks out of the box',
      edit(BOX, 7, 'text   │', 'text that is long │'),
      'box-crooked',
    ],
    ['a row that is too short for the box', edit(BOX, 7, 'text   │', 'text │'), 'box-crooked'],
  ])('reports %s', (_name, lines, check) => {
    expect(inspect(lines)).toContain(check)
  })

  it('reports text nobody can see', () => {
    const run = { x: 0, text: 'secret', fg: '#101010', bg: '#101010', bold: false, dim: false }
    const styled = [[{ ...run, inverse: false }]]
    const findings = checkFrame({ lines: LIST, alternate: true, styled })
    expect(findings.map((one) => one.check)).toEqual(['invisible-text'])
  })
})

describe('checkRows', () => {
  const rows = () => LIST.slice(5).map((line, y) => parseRow(line, y)!)
  const expected: ExpectedRow[] = [
    { name: 'beta', type: 'dependencies', range: null, latest: '^2.0.0', marks: [] },
    {
      ...{ name: '@acme/tool', type: 'devDependencies', range: '^1.2.0', latest: '^2.0.0' },
      marks: ['HIGH'],
    },
    { name: 'alpha', type: 'dependencies', range: '^1.2.0', latest: null, marks: [] },
  ].map((row) => ({ ...row, spec: '^1.0.0', files: ['package.json'] }) as ExpectedRow)
  const checks = (seen: ReturnType<typeof rows>, wanted = expected) =>
    checkRows(seen, wanted).map((finding) => finding.check)

  it('accepts the whole list in order', () => {
    expect(checks(rows())).toEqual([])
    // A narrow window cuts long names and versions in the middle.
    const [tool, alpha, beta] = rows()
    expect(checks([tool, { ...alpha, current: '^1…0' }, beta])).toEqual([])
    expect(checks([{ ...tool, name: '@ac...ol', cut: true }, alpha, beta])).toEqual([])
  })

  it('reports rows that are lost, extra, doubled, out of order or wrong', () => {
    const [tool, alpha, beta] = rows()
    expect(checks([tool, beta])).toEqual(['lost-row'])
    expect(checks([tool, alpha, beta], expected.slice(1))).toEqual(['unexpected-row'])
    expect(checks([tool, alpha, alpha, beta])).toEqual(['duplicate-row'])
    expect(checks([alpha, tool, beta])).toEqual(['order'])
    expect(checks([tool, { ...alpha, range: '^1.1.0' }, beta])).toEqual(['wrong-version'])
    expect(checks([{ ...tool, badges: ['P'] }, alpha, beta])).toEqual([
      'unexpected-row',
      'lost-row',
    ])
  })

  it('reports a badge that is wrong, missing or too much', () => {
    const [tool, alpha, beta] = rows()
    expect(checks([{ ...tool, badges: ['LOW', 'D'] }, alpha, beta])).toEqual(['wrong-badge'])
    expect(checks([{ ...tool, badges: ['D'] }, alpha, beta])).toEqual(['wrong-badge'])
    expect(checks([tool, { ...alpha, badges: ['DEPR'] }, beta])).toEqual(['wrong-badge'])
  })
})

describe('checkAnnounced', () => {
  // One package twice, with a version each: the confirmation names it once.
  const changes = [
    { name: 'pkg', to: '^1.9.0' },
    { name: 'pkg', to: '^2.0.0' },
    { name: '@acme/tool', to: '^3.0.0' },
  ]
  const said = (lines: string[], count = 2, confirmed = true) =>
    checkAnnounced(
      `${lines.join('\n')}\nSuccessfully upgraded ${count} package(s)`,
      changes,
      confirmed
    )
  const both = ['  • pkg → ^2.0.0 (major)', '  • @acme/tool → ^3.0.0 (major)']

  it('accepts one line for every package and their number at the end', () => {
    expect(said(both)).toEqual([])
    expect(said([], 2, false)).toEqual([])
    expect(checkAnnounced('', [], true)).toEqual([])
  })

  it('reports a version nobody picked, a package that is not named, and a wrong number', () => {
    expect(said([both[0], '  • @acme/tool → ^1.0.0 (major)'])).toMatchObject([
      {
        check: 'wrong-confirmation',
        detail: 'asks about @acme/tool → ^1.0.0, which was not picked',
      },
    ])
    expect(said([both[0]])).toMatchObject([
      { check: 'wrong-confirmation', detail: 'asks about 1 packages, 2 were picked' },
    ])
    expect(said(both, 3)).toMatchObject([
      { check: 'wrong-message', detail: 'says that it upgraded 3 packages, it was 2' },
    ])
    expect(checkAnnounced('', changes, false)).toMatchObject([{ check: 'wrong-message' }])
  })
})

describe('checkLoading', () => {
  const paint = (lines: string[], clears = 0): Paint => ({
    ...{ at: 0, bytes: 1, clears, alternate: true, lines },
  })
  const two = [...edit(LIST, 3, 'all 3', 'all 2').slice(0, 7)]
  const checks = (paints: Paint[]) => checkLoading(paints).map((finding) => finding.check)

  it('accepts a list that only grows', () => {
    expect(checks([paint(two, 1), paint(LIST)])).toEqual([])
  })

  it('reports rows that vanish, blank frames and full redraws', () => {
    expect(checks([paint(LIST), paint(two)])).toEqual(['rows-vanished'])
    expect(checks([paint(two), paint(LIST.map(() => ''))])).toEqual(['blank-frame'])
    expect(checks([paint(two, 1), paint(LIST, 1)])).toEqual(['flicker'])
  })
})

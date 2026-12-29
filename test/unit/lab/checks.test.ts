import { describe, expect, it } from 'vitest'
import {
  type Change,
  checkAnnounced,
  checkConfirmation,
  checkFrame,
  checkLoading,
  checkQuestionShown,
  checkRows,
  confirmationOf,
} from '../../lab/checks.mts'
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

describe('confirmationOf', () => {
  const change = (from: string, to: string, over: Partial<Change> = {}): Change => ({
    ...{ file: 'package.json', type: 'dependencies', name: 'pkg', from, to },
    ...over,
  })

  it('needs one line for a package while all of it gets the same', () => {
    expect(confirmationOf([change('^1.0.0', '^1.9.0')])).toEqual(['pkg → ^1.9.0 (range)'])
    expect(confirmationOf([change('^1.0.0', '^2.0.0')])).toEqual(['pkg → ^2.0.0 (latest, major)'])
    expect(confirmationOf([change('~1.0.0', '~1.9.0')])).toEqual(['pkg → ~1.9.0 (latest)'])
    expect(confirmationOf([change('^0.1.0', '^0.2.0')])).toEqual(['pkg → ^0.2.0 (latest, major)'])
    const twice = [change('^1.0.0', '^1.9.0'), change('^1.2.0', '^1.9.0', { file: 'a/b.json' })]
    expect(confirmationOf(twice)).toEqual(['pkg → ^1.9.0 (range) (2 instances)'])
  })

  it('needs one for each row, with what tells them apart, when they get something different', () => {
    const rows = [
      change('^1.0.0', '^1.9.0'),
      change('^1.0.0', '^2.0.0', { type: 'peerDependencies' }),
      change('1.0.0', '2.0.0', { type: 'devDependencies' }),
      change('1.0.0', '2.0.0', { type: 'devDependencies', file: 'a/package.json' }),
      change('^1.0.0', '^2.0.0', { type: 'catalog', catalog: 'default' }),
      change('^1.0.0', '^1.9.0', { type: 'catalog', catalog: 'old' }),
    ]
    expect(confirmationOf(rows)).toEqual([
      'pkg ^1.0.0 → ^1.9.0 (range)',
      'pkg ^1.0.0 → ^2.0.0 (latest, major, peer)',
      'pkg 1.0.0 → 2.0.0 (latest, major, dev) (2 instances)',
      'pkg ^1.0.0 → ^2.0.0 (latest, major, catalog)',
      'pkg ^1.0.0 → ^1.9.0 (range, catalog:old)',
    ])
  })
})

describe('checkAnnounced', () => {
  const changes: Change[] = [
    ['pkg', '^1.0.0', '^1.9.0', 'package.json'],
    ['pkg', '^1.1.0', '^2.0.0', 'packages/one/package.json'],
    ['@acme/tool', '^2.0.0', '^3.0.0', 'package.json'],
  ].map(([name, from, to, file]) => ({ name, from, to, file, type: 'dependencies' }))
  const all = [
    '  • pkg ^1.0.0 → ^1.9.0 (range)',
    '  • pkg ^1.1.0 → ^2.0.0 (latest,',
    '    major)',
    '  • @acme/tool → ^3.0.0 (latest, major)',
  ]
  const text = (list: string[], count = 2, files = '2 package.json') =>
    [
      ...['📋 Upgrade Summary', `${files} file(s) will be modified`, ''],
      ...[`🚀 Ready to upgrade ${count} package(s):`, ...list],
      ...[
        'Press Enter/Y to proceed, N to go back',
        '',
        `Successfully upgraded ${count} package(s)`,
      ],
    ].join('\n')
  const said = (...what: Parameters<typeof text>) => checkAnnounced(text(...what), changes, true)
  const wrong = (detail: string) => [{ check: 'wrong-confirmation', detail }]

  it('accepts a line for everything that is written, wrapped or not, and the right numbers', () => {
    expect(said(all)).toEqual([])
    expect(said([...all, '', 'Not included: 3 of 5 packages'])).toEqual([])
    expect(checkAnnounced(text([]), changes, false)).toEqual([])
    expect(checkAnnounced('', [], false)).toEqual([])
  })

  it('goes by the last question when there was more than one', () => {
    const other = text(['  • other → 1.0.0 (range)'], 1, '1 package.json')
    expect(checkConfirmation(`${other}\n${text(all)}`, changes)).toEqual([])
    expect(checkConfirmation(`${text(all)}\n${other}`, changes)).not.toEqual([])
  })

  it('reports a line that is wrong, missing, doubled or too much', () => {
    expect(said(all.with(0, '  • pkg ^1.0.0 → ^1.8.0 (range)'))).toEqual([
      ...wrong('asks about "pkg ^1.0.0 → ^1.8.0 (range)", which was not picked'),
      ...wrong('does not ask about "pkg ^1.0.0 → ^1.9.0 (range)"'),
    ])
    expect(said(all.slice(0, 3))).toEqual(
      wrong('does not ask about "@acme/tool → ^3.0.0 (latest, major)"')
    )
    expect(said([...all, all[0]])).toEqual(wrong('asks about something twice'))
    expect(said([...all, '  • other → 2.0.0 (range)'])).toEqual(
      wrong('asks about "other → 2.0.0 (range)", which was not picked')
    )
  })

  it('reports a wrong number of packages or files', () => {
    expect(said(all, 3)).toEqual([
      ...wrong('counts 3 packages, 2 were picked'),
      { check: 'wrong-message', detail: 'says that it upgraded 3 packages, it was 2' },
    ])
    expect(said(all, 2, '3 package.json')).toEqual(
      wrong('says that it modifies 3 package.json, it is 2 package.json')
    )
    expect(checkAnnounced('', changes, false)).toMatchObject([{ check: 'wrong-message' }])
  })
})

describe('checkQuestionShown', () => {
  it('wants the top of the question on the screen, or how long the list is', () => {
    const asked = ['  • a → 1.0.0 (range)', 'Press Enter/Y to proceed, N to go back']
    expect(checkQuestionShown(['🚀 Ready to upgrade 1 package(s):', ...asked])).toEqual([])
    // Also where a narrow window has broken the sentence.
    expect(checkQuestionShown([...asked, '19 package(s) in', 'all. Scroll up.'])).toEqual([])
    expect(checkQuestionShown([...asked, '19 package(s)', 'in all. Scroll up.'])).toEqual([])
    expect(checkQuestionShown(asked)).toEqual([
      {
        check: 'wrong-confirmation',
        detail: 'the top of the question has scrolled away, and nothing says so',
      },
    ])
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

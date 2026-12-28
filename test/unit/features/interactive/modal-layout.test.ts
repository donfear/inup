import chalk from 'chalk'
import { describe, expect, it } from 'vitest'
import {
  fitModalSections,
  getModalHeight,
  getModalPadding,
  getModalWidth,
  renderModalFrame,
  renderModalRow,
} from '../../../../src/features/interactive/modal/layout'
import { getVisualLength, stripAnsi } from '../../../../src/shared/terminal'
import { screenOf } from '../../../helpers/screen'

describe('modal layout primitives', () => {
  it('renders centered modal frames', () => {
    const lines = renderModalFrame([{ key: 'header', rows: ['Title'], required: true }], {
      terminalWidth: 80,
      terminalHeight: 20,
      minWidth: 60,
      maxWidth: 60,
    })

    const topBorder = lines.find((line) => line.includes('╭'))!
    expect(topBorder.startsWith('          ')).toBe(true)
  })

  it('trims low-priority sections first when height is constrained', () => {
    const sections = fitModalSections(
      [
        { key: 'header', rows: ['Title'], required: true },
        { key: 'description', rows: ['a', 'b', 'c'] },
        { key: 'homepage', rows: ['link'] },
      ],
      6,
      ['homepage', 'description']
    )

    expect(sections.find((section) => section.key === 'homepage')).toBeUndefined()
    expect(sections.find((section) => section.key === 'description')?.rows).toEqual(['a', 'b'])
  })

  it('measures ANSI and wide characters correctly for modal rows', () => {
    renderModalRow(2, 20, `${chalk.red('abc')}🙂`)
    expect(getVisualLength(`${chalk.red('abc')}🙂`)).toBe(5)
  })

  it('measures emoji presentation (VS16) as wide, text presentation as narrow', () => {
    expect(getVisualLength('ℹ️')).toBe(2)
    // Bare U+26A0 has text presentation: terminals render it one column wide,
    // and string-width agrees (the old heuristic mis-scored it as 2).
    expect(getVisualLength('⚠')).toBe(1)
    expect(getVisualLength('⚠️')).toBe(2)
  })

  it('keeps borders aligned across plain, CJK, emoji, colored, and hyperlink rows', () => {
    const modalWidth = 40
    const padding = 3
    const rows = [
      'plain text',
      '你好世界パッケージ',
      'emoji 🚀 and family 👨‍👩‍👧‍👦',
      `${chalk.red('colored')} ${chalk.bold('bold')}`,
      '\u001b]8;;https://example.com\u0007homepage\u001b]8;;\u0007',
      '',
    ]

    // Every row must render at exactly padding + modalWidth columns, or the
    // right border drifts. This is the invariant the width swap must uphold.
    const widths = rows.map((row) => getVisualLength(renderModalRow(padding, modalWidth, row)))
    expect(widths).toEqual(rows.map(() => padding + modalWidth))
  })

  it('keeps the border in its column in a terminal that measures emoji differently', async () => {
    // Joined emoji are two columns wide in some terminals and eight in others, and a check mark
    // with an emoji selector is two or one. No measuring gets both right.
    const rows = ['👩‍👩‍👧‍👦👩‍👩‍👧‍👦👩‍👩‍👧‍👦 family', '✔️ ✔️ ✔️ done', '👍🏽 ok', 'plain']
    const lines = rows.map((row) => renderModalRow(3, 24, row))
    const { cells } = await screenOf(lines.join('\n'), 60, 5)
    for (const row of cells.slice(0, rows.length)) {
      expect(row[26]).toBe('│')
      expect(row.slice(27).join('').trim()).toBe('')
    }
    expect(lines[3]).toBe(`   ${chalk.gray('│')} plain${' '.repeat(16)}${chalk.gray('│')}`)
  })

  it('renders every frame line at the same visual width with mixed content', () => {
    const lines = renderModalFrame(
      [
        { key: 'header', rows: ['📦 test-pkg'], required: true },
        { key: 'description', rows: ['一个用于升级依赖的交互式命令行工具'] },
      ],
      { terminalWidth: 80, terminalHeight: 20, minWidth: 60, maxWidth: 60 }
    )

    const widths = lines.filter((line) => line !== '').map((line) => getVisualLength(line))
    expect(new Set(widths).size).toBe(1)
  })

  it('never makes a box wider than the terminal, whatever its minimum', () => {
    expect(getModalWidth(200, 60, 120)).toBe(120)
    expect(getModalWidth(80, 60, 120)).toBe(74)
    expect(getModalWidth(62, 60, 120)).toBe(60)
    expect(getModalWidth(50, 60, 120)).toBe(50)
    // Room for the borders is the least a box can be drawn with.
    expect(getModalWidth(1, 60, 120)).toBe(5)
    expect(getModalPadding(80, 74)).toBe(3)
    expect(getModalPadding(1, 5)).toBe(0)
  })

  it('never makes a box taller than the rows there are', () => {
    expect(getModalHeight(26)).toBe(24)
    expect(getModalHeight(12)).toBe(10)
    expect(getModalHeight(11)).toBe(10)
    expect(getModalHeight(9)).toBe(9)
    // Borders, a two-line title, its separator, one row to scroll and the position.
    expect(getModalHeight(2)).toBe(7)
  })

  it('cuts a row that is wider than the box, so the right border stays in place', () => {
    const row = stripAnsi(renderModalRow(1, 20, `${chalk.red('a long')} row that does not fit`))
    expect(row).toBe(' │ a long row th... │')

    const link = '\u001b]8;;https://example.com\u0007a link with a long label\u001b]8;;\u0007'
    expect(stripAnsi(renderModalRow(0, 20, link))).toBe('│ a link with a... │')
    expect(renderModalRow(0, 20, link)).toContain('\u001b]8;;\u0007') // the link is closed
  })

  it('keeps a row with line breaks or tabs on one line', () => {
    expect(stripAnsi(renderModalRow(0, 16, 'a\n\tb\r\nc'))).toBe('│ a b c        │')
  })
})

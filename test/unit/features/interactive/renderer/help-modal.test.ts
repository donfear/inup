import { describe, expect, it } from 'vitest'
import { getHelpGroups } from '../../../../../src/features/interactive/keymap'
import { renderHelpModal } from '../../../../../src/features/interactive/renderer/help-modal'
import { getVisualLength, stripAnsi } from '../../../../../src/shared/terminal/text'

const plain = (lines: string[]) => lines.map(stripAnsi).join('\n')

/** The text inside the box as one line, as it reads when long entries wrap. */
const words = (lines: string[]) =>
  lines
    .map((line) => stripAnsi(line).replace(/│/g, ' '))
    .join(' ')
    .replace(/\s+/g, ' ')

describe('renderHelpModal', () => {
  it('renders the title and every keymap group with its bindings', () => {
    const text = words(renderHelpModal(100, 60).lines)

    expect(text).toContain('Keyboard Shortcuts')
    for (const { group, bindings } of getHelpGroups()) {
      expect(text).toContain(group)
      for (const binding of bindings) {
        expect(text).toContain(binding.help)
      }
    }
  })

  it('wraps entries wider than the box under their own text, inside the border', () => {
    const { lines } = renderHelpModal(100, 60)
    const box = lines.filter(Boolean).map(stripAnsi)
    expect(new Set(box.map((line) => getVisualLength(line.trimStart())))).toEqual(new Set([76]))

    const first = box.findIndex((line) => line.includes('Select all latest updates'))
    const textColumn = box[first].indexOf('Select all latest')
    expect(box[first + 1].search(/[a-z]/)).toBe(textColumn)
  })

  it.each([
    [40, 8],
    [54, 20],
    [30, 7],
  ])('fits a %i-column window with %i free rows and can scroll to every entry', (columns, rows) => {
    const { maxScrollOffset } = renderHelpModal(columns, rows)
    let seen = ''
    for (let offset = 0; offset <= maxScrollOffset; offset++) {
      const { lines } = renderHelpModal(columns, rows, offset)
      expect(lines.length).toBeLessThanOrEqual(rows)
      for (const line of lines) expect(getVisualLength(line)).toBeLessThanOrEqual(columns)
      seen += ` ${words(lines)}`
    }
    for (const { bindings } of getHelpGroups()) {
      for (const { displayKeys } of bindings) expect(seen).toContain(displayKeys)
    }
  })

  it('does not scroll on tall terminals', () => {
    const result = renderHelpModal(100, 60)

    expect(result.usesInternalScroll).toBe(false)
    expect(result.maxScrollOffset).toBe(0)
    expect(plain(result.lines)).not.toContain('Lines ')
  })

  it('scrolls with a range footer on short terminals', () => {
    const result = renderHelpModal(100, 12, 0)

    expect(result.usesInternalScroll).toBe(true)
    expect(result.maxScrollOffset).toBeGreaterThan(0)
    expect(plain(result.lines)).toMatch(/Lines 1-\d+ of \d+/)
  })

  it('clamps the scroll offset to the maximum', () => {
    const atMax = renderHelpModal(100, 12, 999)
    const exact = renderHelpModal(100, 12, atMax.maxScrollOffset)

    expect(atMax.lines).toEqual(exact.lines)
    expect(plain(atMax.lines)).toContain(
      `Lines ${atMax.maxScrollOffset + 1}-${atMax.totalContentRows} of ${atMax.totalContentRows}`
    )
  })

  it('respects the 54-76 column width bounds', () => {
    const narrow = stripAnsi(renderHelpModal(60, 30).lines.find((line) => line.includes('╭'))!)
    const wide = stripAnsi(renderHelpModal(200, 30).lines.find((line) => line.includes('╭'))!)

    expect(narrow.trimStart()).toHaveLength(54)
    expect(wide.trimStart()).toHaveLength(76)
  })
})

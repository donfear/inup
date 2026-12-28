import { describe, expect, it } from 'vitest'
import { toSvg } from '../../lab/screenshot.mts'
import type { LabTerminal } from '../../lab/terminal.mts'

/** Uncolored text on a screen of 12 by 6. */
function terminal(lines: string[], alternate: boolean): LabTerminal {
  const screen = Array.from({ length: 6 }, (_, y) => (lines[y] ?? '').padEnd(12))
  const plain = { fg: null, bg: null, bold: false, dim: false, inverse: false }
  return {
    ...{ columns: 12, rows: 6, alternate },
    lines: () => screen.map((line) => line.trimEnd()),
    grid: () => screen.map((line) => [...line]),
    styled: () => screen.map((text) => [{ x: 0, text, ...plain }]),
  } as unknown as LabTerminal
}

const heightOf = (svg: string) => Number(/height="([\d.]+)"/.exec(svg)?.[1])

describe('toSvg', () => {
  it('shows all of a full-screen view, also what is empty', () => {
    const full = heightOf(toSvg(terminal(['one'], true)))
    expect(heightOf(toSvg(terminal(['one', '', '', '', '', 'six'], true)))).toBe(full)
  })

  it('ends after the last line of ordinary output', () => {
    const [one, three] = [['one'], ['one', '', 'three']].map((lines) =>
      heightOf(toSvg(terminal(lines, false)))
    )
    expect(three).toBe(one * 3)
    expect(toSvg(terminal(['one', '', 'three'], false))).toContain('>three ')
    expect(heightOf(toSvg(terminal([], false)))).toBe(one)
  })

  it('escapes what would be markup', () => {
    expect(toSvg(terminal(['<a> & b'], true))).toContain('&lt;a&gt; &amp; b')
  })
})

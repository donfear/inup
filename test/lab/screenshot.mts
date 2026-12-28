import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import type { LabTerminal } from './terminal.mts'

const CELL = { width: 8.4, height: 18 }
/** What a dark terminal shows for the colors a program leaves to it. */
const DEFAULT = { fg: '#d0d0d0', bg: '#000000' }
const BASIC = `#000000 #cd3131 #0dbc79 #e5e510 #2472c8 #bc3fbc #11a8cd #e5e5e5
  #666666 #f14c4c #23d18b #f5f543 #3b8eea #d670d6 #29b8db #ffffff`.split(/\s+/)

const escapeXml = (text: string) =>
  text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char] ?? char)

/** The screen as an SVG picture: all of a full-screen view, or the lines that were printed. */
export function toSvg(terminal: LabTerminal): string {
  const paint = (color: string | null, fallback: string) =>
    color === null ? fallback : color.startsWith('#') ? color : (BASIC[Number(color)] ?? fallback)
  const printed = terminal.lines().findLastIndex((line) => line !== '') + 1
  const rows = terminal.alternate ? terminal.rows : Math.max(1, printed)
  const [width, height] = [terminal.columns * CELL.width, rows * CELL.height]
  const grid = terminal.grid()
  const boxes: string[] = []
  const texts: string[] = []
  for (const [y, runs] of terminal.styled().slice(0, rows).entries()) {
    for (const [index, run] of runs.entries()) {
      let fg = paint(run.fg, DEFAULT.fg)
      let bg = paint(run.bg, DEFAULT.bg)
      if (run.inverse) [fg, bg] = [bg, fg]
      const end = runs[index + 1]?.x ?? terminal.columns
      const [x, top] = [run.x * CELL.width, y * CELL.height]
      const wide = (end - run.x) * CELL.width
      boxes.push(
        `<rect x="${x}" y="${top}" width="${wide + 0.5}" height="${CELL.height + 0.5}" fill="${bg}"/>`
      )
      if (!run.text.trim()) continue
      const style = `${run.bold ? ' font-weight="bold"' : ''}${run.dim ? ' opacity="0.6"' : ''}`
      // Anything but plain letters goes to its own cell: fonts draw lines and symbols in other
      // widths, and a box edge that looks crooked here would be read as a bug in inup.
      const cells = grid[y].slice(run.x, end)
      for (let from = 0, to = 1; from < cells.length; from = to++) {
        const plain = /^[ -~]$/.test(cells[from])
        while (plain && /^[ -~]$/.test(cells[to] ?? '')) to++
        const text = cells.slice(from, to).join('')
        if (!text.trim()) continue
        const room = plain ? ` textLength="${(to - from) * CELL.width}"` : ''
        texts.push(
          `<text x="${x + from * CELL.width}" y="${top + 13.5}"${room} fill="${fg}"${style} xml:space="preserve">${escapeXml(text)}</text>`
        )
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="Menlo, DejaVu Sans Mono, monospace" font-size="14">${boxes.join('')}${texts.join('')}</svg>`
}

/** Writes a picture of the screen: SVG, or PNG when the name ends in .png and rsvg-convert is there. */
export function saveScreenshot(terminal: LabTerminal, file: string): void {
  const svg = toSvg(terminal)
  if (file.endsWith('.png')) execFileSync('rsvg-convert', ['--output', file], { input: svg })
  else writeFileSync(file, svg)
}

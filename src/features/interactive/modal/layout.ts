import chalk from 'chalk'
import { clamp } from '../../../shared/math'
import { getVisualLength, truncatePlainText } from '../../../shared/terminal'
import type { ModalSection } from './types'

export interface RenderModalOptions {
  terminalWidth: number
  terminalHeight: number
  minWidth: number
  maxWidth: number
}

/** Two borders, a space beside each, and one column of text. */
const NARROWEST_BOX = 5
/** Two borders, two title rows, their separator, one row to scroll, and the scroll position. */
const LOWEST_BOX = 7

/** The terminal's width beats `minWidth`: a box past the edge wraps and breaks every line below. */
export function getModalWidth(terminalWidth: number, minWidth: number, maxWidth: number): number {
  const wanted = clamp(terminalWidth - 6, minWidth, maxWidth)
  return Math.max(NARROWEST_BOX, Math.min(wanted, terminalWidth))
}

/** Columns to the left of a centered box. */
export function getModalPadding(terminalWidth: number, modalWidth: number): number {
  return Math.max(0, Math.floor((terminalWidth - modalWidth) / 2))
}

/** Rows of a box that scrolls: two to spare in a tall window, never more than `availableRows`. */
export function getModalHeight(availableRows: number): number {
  return Math.max(LOWEST_BOX, Math.min(Math.max(10, availableRows - 2), availableRows))
}

// Joined emoji, emoji selectors and most emoji: terminals disagree on how many columns they take.
const UNCERTAIN_WIDTH = /[\u200d\ufe0e\ufe0f\u{1f000}-\u{1faff}]/u

export function renderModalRow(padding: number, modalWidth: number, text: string): string {
  const width = modalWidth - 4
  const row = truncatePlainText(text.replace(/[\t\r\n]+/g, ' '), width)
  const rowPadding = Math.max(0, width - getVisualLength(row))
  // Then the border goes to its column by address, over whatever stuck out.
  const toBorder = UNCERTAIN_WIDTH.test(row) ? `\x1b[${padding + modalWidth}G\x1b[K` : ''

  return (
    ' '.repeat(padding) +
    chalk.gray('│') +
    ' ' +
    row +
    ' '.repeat(rowPadding) +
    ' ' +
    toBorder +
    chalk.gray('│')
  )
}

export function renderModalSeparator(padding: number, modalWidth: number): string {
  return ' '.repeat(padding) + chalk.gray(`├${'─'.repeat(modalWidth - 2)}┤`)
}

export function fitModalSections(
  sections: ModalSection[],
  maxHeight: number,
  trimOrder: string[]
): ModalSection[] {
  const activeSections = sections.map((section) => ({ ...section, rows: [...section.rows] }))

  while (getModalFrameHeight(activeSections) > maxHeight) {
    let trimmed = false

    for (const key of trimOrder) {
      const section = activeSections.find(
        (candidate) => candidate.key === key && candidate.rows.length > 0 && !candidate.required
      )
      if (!section) {
        continue
      }

      if (section.rows.length === 1) {
        section.rows = []
      } else {
        section.rows = section.rows.slice(0, -1)
      }
      trimmed = true
      break
    }

    if (!trimmed) {
      break
    }
  }

  return activeSections.filter((section) => section.rows.length > 0)
}

export function getModalSectionRowCount(sections: ModalSection[]): number {
  const visible = sections.filter((section) => section.rows.length > 0)
  return visible.reduce((sum, section, index) => sum + section.rows.length + (index > 0 ? 1 : 0), 0)
}

export function getModalFrameHeight(sections: ModalSection[]): number {
  return 2 + getModalSectionRowCount(sections)
}

export function renderModalFrame(sections: ModalSection[], options: RenderModalOptions): string[] {
  const modalWidth = getModalWidth(options.terminalWidth, options.minWidth, options.maxWidth)
  const padding = getModalPadding(options.terminalWidth, modalWidth)
  const contentHeight = getModalFrameHeight(sections)
  const topPadding = Math.max(0, Math.floor((options.terminalHeight - contentHeight) / 2))
  const lines: string[] = []

  for (let i = 0; i < topPadding; i++) {
    lines.push('')
  }

  lines.push(' '.repeat(padding) + chalk.gray(`╭${'─'.repeat(modalWidth - 2)}╮`))

  sections.forEach((section, index) => {
    if (index > 0) {
      lines.push(renderModalSeparator(padding, modalWidth))
    }

    section.rows.forEach((row) => {
      lines.push(renderModalRow(padding, modalWidth, row))
    })
  })

  lines.push(' '.repeat(padding) + chalk.gray(`╰${'─'.repeat(modalWidth - 2)}╯`))

  return lines
}

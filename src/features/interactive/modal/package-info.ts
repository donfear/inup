import chalk from 'chalk'
import type { PackageSelectionState } from '../../../shared/types'
import {
  fitModalSections,
  getModalFrameHeight,
  getModalHeight,
  getModalPadding,
  getModalSectionRowCount,
  getModalWidth,
  renderModalFrame,
  renderModalRow,
  renderModalSeparator,
} from './layout'
import { buildPackageInfoSections } from './package-info-sections'
import type { InfoModalTab, ModalSection } from './types'

export interface ModalRenderResult {
  lines: string[]
  maxScrollOffset: number
  totalContentRows: number
  usesInternalScroll: boolean
}

export function renderPackageInfoLoading(
  state: PackageSelectionState,
  terminalWidth: number = 80,
  terminalHeight: number = 24
): ModalRenderResult {
  const sections: ModalSection[] = [
    {
      key: 'loading',
      rows: [chalk.cyan('Loading package info'), chalk.white(state.name)],
      required: true,
      behavior: 'status',
    },
  ]

  return {
    lines: renderModalFrame(sections, {
      terminalWidth,
      terminalHeight,
      minWidth: 50,
      maxWidth: 120,
    }),
    maxScrollOffset: 0,
    totalContentRows: 2,
    usesInternalScroll: false,
  }
}

export function renderPackageInfoModal(
  state: PackageSelectionState,
  terminalWidth: number = 80,
  terminalHeight: number = 24,
  scrollOffset: number = 0,
  activeTab: InfoModalTab = 'info'
): ModalRenderResult {
  const modalWidth = getModalWidth(terminalWidth, 60, 120)
  const allSections = buildPackageInfoSections(state, modalWidth, activeTab)
  const maxHeight = getModalHeight(terminalHeight)
  const trimOrder = ['homepage', 'changelog', 'description']
  const compactSections = fitModalSections(allSections, maxHeight, trimOrder)

  if (getModalFrameHeight(compactSections) <= maxHeight) {
    return {
      lines: renderModalFrame(compactSections, {
        terminalWidth,
        terminalHeight: Math.max(8, terminalHeight - 4),
        minWidth: 60,
        maxWidth: 120,
      }),
      maxScrollOffset: 0,
      totalContentRows: 0,
      usesInternalScroll: false,
    }
  }

  const fixedModalHeight = maxHeight
  const padding = getModalPadding(terminalWidth, modalWidth)

  // 'pinned' sections stay in place above the ones that scroll, as long as they leave a few rows
  // to scroll in. In a window too low for that only the title stays, so every row can be reached.
  const reservedBodyRows = 3 + 1 // and the separator above them
  const fittedPinned = fitModalSections(
    allSections.filter((section) => section.behavior === 'pinned'),
    fixedModalHeight - reservedBodyRows,
    trimOrder
  )
  const pinnedFit =
    allSections.some((section) => section.behavior !== 'pinned') &&
    getModalFrameHeight(fittedPinned) <= fixedModalHeight - reservedBodyRows
  const pinnedSections = pinnedFit ? fittedPinned : allSections.slice(0, 1)
  const bodySections = pinnedFit
    ? allSections.filter((section) => section.behavior !== 'pinned')
    : allSections.slice(1)
  const pinnedRowCount = getModalSectionRowCount(pinnedSections)
  // Something always scrolls here, so its separator row is always subtracted.
  const availableForBody = fixedModalHeight - 2 - pinnedRowCount - 1

  const bodyRows: Array<{ row: string; sectionIndex: number }> = []
  bodySections.forEach((section, index) => {
    if (index > 0) {
      bodyRows.push({ row: '__SEPARATOR__', sectionIndex: index })
    }
    for (const row of section.rows) {
      bodyRows.push({ row, sectionIndex: index })
    }
  })

  // The sections did not fit even after trimming, so the rows below the title or the pinned
  // sections always overflow, and the last line always tells where the reader is.
  const totalScrollableRows = bodyRows.length
  const visibleBodyRows = availableForBody - 1
  const maxScroll = totalScrollableRows - visibleBodyRows
  const clampedOffset = Math.min(scrollOffset, maxScroll)
  const lastVisibleRow = clampedOffset + visibleBodyRows
  const atEndOfNotes = lastVisibleRow === totalScrollableRows && pinnedFit && activeTab === 'info'
  const footer = state.releaseNotesLoadingVersion
    ? `Loading release notes for v${state.releaseNotesLoadingVersion}`
    : atEndOfNotes
      ? 'End of release notes'
      : `Lines ${clampedOffset + 1}-${lastVisibleRow} of ${totalScrollableRows}`
  const visibleSlice = bodyRows.slice(clampedOffset, lastVisibleRow)
  const lines: string[] = []
  const topPadding = Math.max(0, Math.floor((terminalHeight - fixedModalHeight) / 2))
  for (let i = 0; i < topPadding; i++) {
    lines.push('')
  }

  lines.push(' '.repeat(padding) + chalk.gray(`╭${'─'.repeat(modalWidth - 2)}╮`))

  pinnedSections.forEach((section, sectionIndex) => {
    if (sectionIndex > 0) {
      lines.push(renderModalSeparator(padding, modalWidth))
    }
    for (const row of section.rows) {
      lines.push(renderModalRow(padding, modalWidth, row))
    }
  })

  // bodySections is never empty on the scroll path (see above), so a
  // separator between the pinned rows and the body is always drawn.
  lines.push(renderModalSeparator(padding, modalWidth))

  for (const entry of visibleSlice) {
    lines.push(
      entry.row === '__SEPARATOR__'
        ? renderModalSeparator(padding, modalWidth)
        : renderModalRow(padding, modalWidth, entry.row)
    )
  }
  lines.push(renderModalRow(padding, modalWidth, chalk.gray(footer)))
  lines.push(' '.repeat(padding) + chalk.gray(`╰${'─'.repeat(modalWidth - 2)}╯`))

  return {
    lines,
    maxScrollOffset: maxScroll,
    totalContentRows: totalScrollableRows,
    usesInternalScroll: true,
  }
}

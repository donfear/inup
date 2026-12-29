import chalk from 'chalk'
import { truncatePlainText } from '../../../../shared/terminal'
import type {
  AuditProgress,
  PackageLoadProgress,
  PackageManagerInfo,
  PackageSelectionState,
} from '../../../../shared/types'
import { getFooterHints } from '../../keymap'
import { getThemeColor, inupLogo } from '../../themes-colors'
import { VersionUtils } from '../version-format'
import {
  computeVersionColumnWidths,
  type PackageListRenderOptions,
  padLineToWidth,
  renderPackageLine,
} from './rows'

function scanLabel(progress: PackageLoadProgress | undefined, width: number): string | undefined {
  if (progress?.phase === 'discovering') {
    const label = 'Scanning for package.json files…'
    const detail = progress.scanningDir
      ? ` ${progress.scanningDir} (found ${progress.packageJsonFiles ?? 0})`
      : ''
    return VersionUtils.getVisualLength(label + detail) <= width ? label + detail : label
  }
  if (progress?.phase === 'collecting') {
    return `Reading dependencies from ${progress.packageJsonFiles ?? 0} package.json files…`
  }
  return undefined
}

export function renderInterface(
  states: PackageSelectionState[],
  currentRow: number,
  scrollOffset: number,
  maxVisibleItems: number,
  activeFilterLabel?: string,
  packageManager?: PackageManagerInfo,
  filterMode?: boolean,
  filterQuery?: string,
  totalPackagesBeforeFilter?: number,
  terminalWidth: number = 80,
  loadingProgress?: PackageLoadProgress,
  auditProgress?: AuditProgress,
  options: PackageListRenderOptions = {},
  notice?: string | null
): string[] {
  const output: string[] = []

  // Appended to the header. These packages are not outdated any more — every version newer
  // than the installed one is inside the window — so the default list has no row for them
  // and the cooldown would otherwise be silent, which is the one thing a security control
  // must never be. The count says "not listed" and names the key that reveals them, because
  // a bare number beside a short list reads as a contradiction and a number nobody can act
  // on is worse than no number at all.
  //
  // "fully held" because rows in the list carry `[HELD]` too, and those are a different
  // thing: they have an upgrade you can take AND something newer that was withheld. These
  // have nothing left to take at all. Without the word, the count reads as a claim that
  // held packages are not listed, which every badge on screen contradicts. The ones with a
  // known vulnerability are listed without `c`, so they don't count here.
  //
  // It disappears once they ARE listed. Its job is done at that point, and it counts unique
  // package NAMES while the list counts rows — one per (name, specifier, dependency type),
  // so a package declared twice is two rows. Both numbers are right and side by side they
  // look like a bug.
  const heldCount = (options.cooldown?.heldCount ?? 0) - (options.cooldownHeldListed ?? 0)
  const heldSuffix = options.cooldown?.unsupported
    ? getThemeColor('warning')('  cooldown inactive: registry has no publish times')
    : heldCount > 0 && !options.cooldownHeldShown
      ? getThemeColor('warning')(`  ${heldCount} fully held by cooldown, not listed — press c`)
      : ''

  const headerLine =
    '  ' +
    inupLogo() +
    (packageManager ? getThemeColor('textSecondary')(` (${packageManager.displayName})`) : '') +
    (activeFilterLabel
      ? getThemeColor('textSecondary')(' - ') + getThemeColor('primary')(activeFilterLabel)
      : '')

  // `inup react` or `only` in the config file: no other package was even looked up, so the list can't
  // pass for the whole project. Cut to fit beside the rest, but always shown: a missing comma
  // (`inup -i react react-dom`) turns a name into a filter, and this is where that shows.
  let onlySuffix = ''
  if (options.onlyPackages?.length) {
    const label = getThemeColor('textSecondary')(' · only ')
    const room = terminalWidth - VersionUtils.getVisualLength(headerLine + label + heldSuffix)
    onlySuffix =
      label +
      getThemeColor('primary')(
        truncatePlainText(options.onlyPackages.join(', '), Math.max(room, 8))
      )
  }
  const fullHeaderLine = headerLine + onlySuffix + heldSuffix
  const headerPadding = Math.max(0, terminalWidth - VersionUtils.getVisualLength(fullHeaderLine))
  output.push(fullHeaderLine + ' '.repeat(headerPadding))
  output.push('')

  if (filterMode) {
    const filterDisplay =
      '  ' +
      chalk.bold.white('Search: ') +
      getThemeColor('primary')(filterQuery || '') +
      getThemeColor('border')('█')
    const padding = Math.max(0, terminalWidth - VersionUtils.getVisualLength(filterDisplay))
    output.push(filterDisplay + ' '.repeat(padding))
  } else if (filterQuery) {
    const filterDisplay =
      '  ' +
      chalk.bold.white('Search: ') +
      getThemeColor('primary')(filterQuery) +
      getThemeColor('textSecondary')(' (press / to edit)')
    const padding = Math.max(0, terminalWidth - VersionUtils.getVisualLength(filterDisplay))
    output.push(filterDisplay + ' '.repeat(padding))
  } else {
    let hintLine = '  '
    for (const { keyLabel, label } of getFooterHints()) {
      const hint = chalk.bold.white(`${keyLabel} `) + getThemeColor('textSecondary')(label)
      const separator = hintLine === '  ' ? '' : '  '
      if (VersionUtils.getVisualLength(hintLine + separator + hint) > terminalWidth) break
      hintLine += separator + hint
    }
    output.push(hintLine)
  }

  const totalPackages = states.length
  const scanStatus = scanLabel(loadingProgress, terminalWidth - 2)
  const totalBeforeFilter = totalPackagesBeforeFilter || totalPackages
  const startItem = scrollOffset + 1
  const endItem = Math.min(scrollOffset + maxVisibleItems, totalPackages)

  const isFiltered = filterMode || totalPackages < totalBeforeFilter
  const quiet = isFiltered ? getThemeColor('textSecondary') : chalk.gray
  const shown =
    totalPackages > maxVisibleItems
      ? `${chalk.white(startItem)}-${chalk.white(endItem)} of ${chalk.white(totalPackages)}`
      : `all ${chalk.white(totalPackages)}`
  let count = quiet(`Showing ${shown} ${isFiltered ? 'matches' : 'packages'}`)
  let shortCount = quiet(shown)
  if (filterMode && totalPackages === 0) {
    count = getThemeColor('warning')('No matches found')
    shortCount = count
  } else if (totalPackages === 0 && scanStatus) {
    count = getThemeColor('textSecondary')(scanStatus)
    shortCount = count
  }

  const keyHint = (key: string, label: string) =>
    `  ${chalk.bold.white(`${key} `)}${chalk.gray(label)}`
  let hint = ''
  if (filterMode) {
    hint = (totalPackages > 0 ? keyHint('Enter', 'Apply') : '') + keyHint('Esc', 'Clear')
  } else if (isFiltered) {
    // Footer already lists D/P/O, M, L, U — status line just shows count + Esc.
    hint = keyHint('Esc', 'Clear filter')
  } else if (!(totalPackages === 0 && scanStatus)) {
    hint = keyHint('Enter', 'Confirm')
  }

  // What the user has to know, as opposed to the hint above.
  let details = ''

  // Enter applies every selected row, including ones the filter hides, so the
  // count covers them all and says how many are out of view.
  const selectedCount = options.selectedCount ?? 0
  if (selectedCount > 0) {
    const hiddenCount = selectedCount - states.filter((s) => s.selectedOption !== 'none').length
    const hidden = hiddenCount > 0 ? getThemeColor('warning')(` (${hiddenCount} hidden)`) : ''
    details += `  ${getThemeColor('textSecondary')(`${selectedCount} selected`)}${hidden}`
  }

  // The loading line carries this count while packages resolve; once it is gone the count
  // stays here, so a failed lookup never passes for a package with nothing to upgrade.
  if (loadingProgress && !loadingProgress.isLoading && loadingProgress.failed > 0) {
    details += `  ${getThemeColor('warning')(`${loadingProgress.failed} unavailable`)}`
  }

  if (auditProgress?.off) {
    // --no-audit: rows without badges must not read as a clean audit.
    details += `  ${getThemeColor('textSecondary')('Audit off · s to run')}`
  } else if (auditProgress && auditProgress.total > 0) {
    // A failed request leaves rows without badges, exactly like a clean audit — say so,
    // or "no badge" would read as "no advisories".
    const auditLabel = auditProgress.isRunning
      ? getThemeColor('textSecondary')(`Audit ${auditProgress.completed}/${auditProgress.total}`)
      : auditProgress.failed > 0
        ? getThemeColor('warning')(
            auditProgress.failed < auditProgress.total
              ? `Audit failed for ${auditProgress.failed} of ${auditProgress.total}`
              : 'Audit failed'
          )
        : getThemeColor('textSecondary')(`Audit ${auditProgress.total}/${auditProgress.total}`)
    details += `  ${auditLabel}`
  }

  // A one-shot notice (e.g. "nothing selected") replaces the status line for a
  // single render so the layout height stays constant.
  // Otherwise a narrow terminal gets the longest form that fits: the hint goes first, then the
  // words around the count, so that a selection or a failed lookup is never what gets cut off.
  const statusContent = notice
    ? getThemeColor('warning')(notice)
    : ([count + hint + details, count + details].find(
        (line) => VersionUtils.getVisualLength(line) + 2 <= terminalWidth
      ) ?? shortCount + details)
  const statusLineFull = truncatePlainText(`  ${statusContent}`, terminalWidth)
  const statusPadding = Math.max(0, terminalWidth - VersionUtils.getVisualLength(statusLineFull))
  output.push(statusLineFull + ' '.repeat(statusPadding))
  output.push('')

  // Sized once per frame over every state (not the visible window), so the
  // columns hold still while scrolling and long prerelease versions get room.
  const columnWidths = options.columnWidths ?? computeVersionColumnWidths(states, terminalWidth)

  for (let i = scrollOffset; i < Math.min(scrollOffset + maxVisibleItems, states.length); i++) {
    output.push(
      renderPackageLine(states[i], i === currentRow, terminalWidth, options, columnWidths)
    )
  }

  const { bulkKey } = options
  let progressLabel: string | undefined
  if (loadingProgress?.isLoading) {
    if (!(totalPackages === 0 && scanStatus)) {
      progressLabel =
        scanStatus ??
        `Loading packages... (${loadingProgress.resolved}/${loadingProgress.total} checked)`
    }
  } else if (bulkKey && auditProgress) {
    // Every package is there, but `m` or `l` still picks the rows the audit turns up.
    progressLabel = `Auditing packages... (${auditProgress.completed}/${auditProgress.total} checked)`
  }

  if (progressLabel) {
    // Once loading is over, the status line carries the failures and the connection is moot.
    const loading = loadingProgress?.isLoading ? loadingProgress : undefined
    const failedLabel = loading?.failed ? ` ${loading.failed} unavailable` : ''
    // Rows that select themselves need an explanation, and a way to stop them.
    const bulkHints = bulkKey
      ? [` — ${bulkKey} also applies to new rows, u stops it`, ` — ${bulkKey} on, u stops it`]
      : []
    const slowHints = loading?.slowNetwork ? [' — slow connection, reduced parallelism'] : []
    let loadingLine =
      '  ' +
      getThemeColor('textSecondary')(progressLabel) +
      (failedLabel ? chalk.yellow(failedLabel) : '')
    // The hints are informational only: shorten or drop one rather than overflow the row
    // and have the line cut off at the terminal edge.
    for (const hints of [bulkHints, slowHints]) {
      const room = terminalWidth - VersionUtils.getVisualLength(loadingLine)
      loadingLine += chalk.dim(hints.find((hint) => hint.length <= room) ?? '')
    }
    loadingLine = truncatePlainText(loadingLine, terminalWidth)
    const loadingPadding = Math.max(0, terminalWidth - VersionUtils.getVisualLength(loadingLine))
    output.push(loadingLine + ' '.repeat(loadingPadding))
  }

  return output.map((line) => padLineToWidth(line, terminalWidth))
}

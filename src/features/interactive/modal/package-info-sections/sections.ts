import path from 'node:path'
import chalk from 'chalk'
import { formatAge } from '../../../../shared/duration'
import { checkNodeEngineCompatibility } from '../../../../shared/engines'
import { describeNotOffered } from '../../../../shared/offers'
import { getVisualLength, truncatePlainText, wrapPlainText } from '../../../../shared/terminal'
import type { PackageSelectionState } from '../../../../shared/types'
import {
  describeFix,
  getVulnerabilityLinkLabel,
  getVulnerabilitySeverityColor,
  selectRepresentativeAdvisory,
} from '../../../audit'
import { truncateMiddle } from '../../renderer/version-format'
import { getThemeColor } from '../../themes-colors'
import type { InfoModalTab, ModalSection } from '../types'
import { buildReleaseNotesSections } from './release-notes'

function formatNumber(num: number | undefined): string {
  if (!num) return 'N/A'
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`
  if (num >= 1000) return `${(num / 1000).toFixed(1)}K`
  return num.toString()
}

function getUsedByPaths(state: PackageSelectionState): string[] {
  // Catalog entries live in pnpm-workspace.yaml; the interesting "used by"
  // answer is the member packages that reference the catalog entry.
  if (state.catalog && state.catalogReferencedBy?.length) {
    return state.catalogReferencedBy
  }
  return state.packageJsonPaths ?? [state.packageJsonPath]
}

function buildTabBarSuffix(activeTab: InfoModalTab, usedByCount: number): string {
  const styleFor = (tab: InfoModalTab) => (tab === activeTab ? chalk.bold.underline : chalk.gray)
  const usedByLabel = `Used by${usedByCount > 0 ? ` (${usedByCount})` : ''}`
  return (
    '  ' +
    chalk.gray('[ ') +
    styleFor('info')('Info') +
    chalk.gray(' │ ') +
    styleFor('usedBy')(usedByLabel) +
    chalk.gray(' ]')
  )
}

export function buildUsedBySections(
  state: PackageSelectionState,
  modalWidth: number
): ModalSection[] {
  const paths = getUsedByPaths(state)
  const cwd = process.cwd()
  const itemWidth = modalWidth - 6 // borders, their padding, and the bullet
  const formatRelative = (absolutePath: string): string => {
    const display = path.relative(cwd, absolutePath) || absolutePath
    return truncatePlainText(display, itemWidth)
  }

  const sections: ModalSection[] = [
    {
      key: 'used-by-summary',
      rows: [
        chalk.bold(
          `${paths.length} package.json file${paths.length === 1 ? '' : 's'} depend on ${state.name}`
        ),
        chalk.gray(
          state.catalog
            ? `Type: ${state.type} • via catalog:${state.catalog}`
            : `Type: ${state.type}`
        ),
      ],
      required: true,
      behavior: 'pinned',
    },
    {
      key: 'used-by-list',
      rows: paths.map((p) => `${chalk.gray('•')} ${formatRelative(p)}`),
      behavior: 'body',
    },
  ]

  // For catalog entries, also show what else the catalog pins — the whole
  // point of a catalog is that these versions move together.
  if (state.catalog && state.catalogEntries?.length) {
    sections.push({
      key: 'catalog-contents',
      rows: [
        chalk.bold(`Catalog "${state.catalog}"`) + chalk.gray(' — pnpm-workspace.yaml'),
        ...state.catalogEntries.map((entry) => {
          const isCurrent = entry.name === state.name
          const label = truncatePlainText(`${entry.name}: ${entry.range}`, itemWidth)
          return isCurrent
            ? `${getThemeColor('packageName')('▸')} ${chalk.bold(label)}`
            : `${chalk.gray('•')} ${label}`
        }),
      ],
      behavior: 'body',
    })
  }

  return sections
}

export function buildPackageInfoSections(
  state: PackageSelectionState,
  modalWidth: number,
  activeTab: InfoModalTab
): ModalSection[] {
  const tabBar = buildTabBarSuffix(activeTab, getUsedByPaths(state).length)
  // A long name gives way to the tabs, and in a narrow box the label does too.
  const besideTabs = modalWidth - 4 - getVisualLength(tabBar)
  const shortestName = 12
  const label = besideTabs >= 'Package: '.length + shortestName ? 'Package: ' : ''
  const name = truncateMiddle(state.name, Math.max(shortestName, besideTabs - label.length))
  const title = chalk.bold(label) + getThemeColor('packageName')(name) + tabBar
  const authorLicense = chalk.gray(`${state.author || 'Unknown'} • ${state.license || 'MIT'}`)
  const currentVersion = chalk.yellow(state.currentVersionSpecifier)
  const targetVersion = chalk.green(
    state.selectedOption === 'range' ? state.rangeVersion : state.latestVersion
  )

  const sections: ModalSection[] = [
    {
      key: 'header',
      rows: [title, authorLicense],
      required: true,
      behavior: 'pinned',
    },
  ]

  if (activeTab === 'usedBy') {
    sections.push(...buildUsedBySections(state, modalWidth))
    return sections
  }

  sections.push({
    key: 'meta',
    rows: [
      `Current: ${currentVersion}  Target: ${targetVersion}`,
      ...(state.catalog
        ? [
            getThemeColor('textSecondary')(
              `Catalog: ${state.catalog} — range lives in pnpm-workspace.yaml`
            ),
          ]
        : []),
      ...(state.weeklyDownloads !== undefined
        ? [getThemeColor('primary')(`Downloads/week: ${formatNumber(state.weeklyDownloads)}`)]
        : []),
    ],
    required: true,
    behavior: 'pinned',
  })

  const warningRows: string[] = []
  const warningContentWidth = Math.max(10, modalWidth - 4)
  if (state.deprecated) {
    // Wrap (don't truncate) so a deprecation URL stays whole and clickable —
    // truncation with "..." produces a dead link. `wrapPlainText` breaks a URL
    // only when it is wider than the box. No emoji marker:
    // terminal fonts disagree on whether such glyphs render one or two columns
    // wide, which throws off the modal's border alignment.
    for (const line of wrapPlainText(`Deprecated: ${state.deprecated}`, warningContentWidth)) {
      warningRows.push(getThemeColor('warning')(line))
    }
  }
  const engineWarning = checkNodeEngineCompatibility(state.enginesNode)
  if (engineWarning) {
    for (const line of wrapPlainText(`Hold: ${engineWarning}`, warningContentWidth)) {
      warningRows.push(getThemeColor('warning')(line))
    }
  }
  if (state.patchHold) {
    const patch = state.patchHold.latest ?? state.patchHold.range
    for (const line of wrapPlainText(
      `Patched: pnpm patch ${patch} is pinned to the installed version. Upgrading leaves it unused and pnpm refuses to install — upgrade this package on its own, then re-create the patch with pnpm patch.`,
      warningContentWidth
    )) {
      warningRows.push(getThemeColor('warning')(line))
    }
  }
  if (state.heldByCooldown) {
    // The row badge can only say [HELD]; this is where a user goes to find out
    // WHICH version is being withheld and how close it is to becoming eligible.
    const hold = state.heldByCooldown
    const others = hold.count > 1 ? ` (+${hold.count - 1} more withheld)` : ''
    // "so when can I have it?" is the next question the hold raises, and the reader should
    // not have to subtract the age from a window somebody else configured.
    const clears =
      hold.eligibleInMinutes > 0
        ? `, ${formatAge(hold.eligibleInMinutes)} left`
        : ', clears on the next run'
    for (const line of wrapPlainText(
      `Cooldown: ${hold.version} published ${formatAge(hold.ageMinutes)} ago — withheld by minimumReleaseAge${clears}${others}`,
      warningContentWidth
    )) {
      warningRows.push(getThemeColor('warning')(line))
    }
  }
  for (const one of state.notOffered ?? []) {
    const why = [describeNotOffered(one), one.deprecated].filter(Boolean).join(': ')
    for (const line of wrapPlainText(`Not offered: ${one.version}, ${why}`, warningContentWidth)) {
      warningRows.push(getThemeColor('warning')(line))
    }
  }
  if (warningRows.length > 0) {
    sections.push({
      key: 'warnings',
      rows: warningRows,
      behavior: 'pinned',
    })
  }

  if (state.homepage) {
    sections.push({
      key: 'homepage',
      rows: [
        `Homepage: ${chalk.underline(getThemeColor('primary')(truncatePlainText(state.homepage, modalWidth - 14)))}`,
      ],
      behavior: 'pinned',
    })
  }

  if (state.description) {
    sections.push({
      key: 'description',
      rows: wrapPlainText(state.description, modalWidth - 4)
        .slice(0, 4)
        .map((line, index, rows) =>
          index === rows.length - 1 && rows.length === 4
            ? truncatePlainText(line, modalWidth - 4)
            : line
        ),
      behavior: 'pinned',
    })
  }

  if (state.vulnerability && state.vulnerability.count > 0) {
    const representative = selectRepresentativeAdvisory(state.vulnerability)
    const severityColor = getVulnerabilitySeverityColor(state.vulnerability.highestSeverity)
    const vulnerabilityRows = [
      chalk.red.bold(
        `${state.vulnerability.count} known vulnerabilit${state.vulnerability.count === 1 ? 'y' : 'ies'} (${severityColor(state.vulnerability.highestSeverity.toUpperCase())})`
      ),
    ]

    if (representative) {
      const severityLabel = ` ${severityColor(`[${representative.severity.toUpperCase()}]`)} `
      const availableTitleWidth = Math.max(0, modalWidth - 4 - getVisualLength(severityLabel))
      vulnerabilityRows.push(
        `${severityLabel}${truncatePlainText(representative.title, availableTitleWidth)}`
      )
    }

    const detailsUrl = state.vulnerability.detailsUrl || representative?.url
    if (detailsUrl) {
      const linkPrefix = ` ${getVulnerabilityLinkLabel(detailsUrl)} `
      const availableLinkWidth = Math.max(0, modalWidth - 4 - getVisualLength(linkPrefix))
      vulnerabilityRows.push(
        `${linkPrefix}${chalk.underline(getThemeColor('primary')(truncatePlainText(detailsUrl, availableLinkWidth)))}`
      )
    }

    if (state.vulnerability.count > 1) {
      vulnerabilityRows.push(chalk.gray(` ... and ${state.vulnerability.count - 1} more`))
    }

    const { count, heldFix, heldFixUnknown, ignoredFix } = state.vulnerability
    const warnings: string[] = []
    if (heldFixUnknown === 'failed') {
      warnings.push('Could not check whether a version that the cooldown holds back fixes it.')
    }
    if (heldFix) {
      warnings.push(
        `${heldFix.version} ${describeFix(heldFix, count)}, but the cooldown holds it back. To take it now, ${heldFix.takeEarly}.`
      )
    }
    if (ignoredFix) {
      warnings.push(
        `${ignoredFix.version} ${describeFix(ignoredFix, count)}, but ignoreMajor and the cooldown hold it back.`
      )
    }
    if (state.heldOnly && !heldFixUnknown && !heldFix && !ignoredFix) {
      warnings.push('No version on offer or held back by the cooldown fixes it.')
    }
    for (const line of warnings.flatMap((text) => wrapPlainText(text, warningContentWidth))) {
      vulnerabilityRows.push(getThemeColor('warning')(line))
    }

    sections.push({
      key: 'vulnerability',
      rows: vulnerabilityRows,
      required: true,
      behavior: 'pinned',
    })
  }

  if (state.repository) {
    sections.push({
      key: 'changelog',
      rows: [
        `Changelog: ${chalk.underline(getThemeColor('primary')(truncatePlainText(state.repository, modalWidth - 15)))}`,
      ],
      behavior: 'pinned',
    })
  }

  sections.push(...buildReleaseNotesSections(state, modalWidth))

  return sections
}

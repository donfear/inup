import { comparePackageNames } from '../../../shared/package-names'
import { findBlockingPatch } from '../../../shared/pnpm-patches'
import type {
  PackageInfo,
  PackageSelectionState,
  PackageUpgradeChoice,
  VulnerabilitySummary,
} from '../../../shared/types'
import {
  applyVersionPrefix,
  parseCurrentVersion,
  toComparableVersion,
} from '../../../shared/versions'

type CachedSummaryFn = (
  name: string,
  version: string,
  type: PackageSelectionState['type']
) => VulnerabilitySummary | undefined

/**
 * Identity of a selectable row. Catalog entries carry the catalog name so a
 * pnpm catalog entry never merges with a direct dependency that happens to have
 * the same name/range/type — they are written to different files.
 */
export function selectionKey(
  name: string,
  versionSpecifier: string,
  type: string,
  catalog?: string
): string {
  const base = `${name}@${versionSpecifier}@${type}`
  return catalog ? `${base}@catalog:${catalog}` : base
}

export function deduplicatePackages(
  packages: PackageInfo[]
): Map<string, { pkg: PackageInfo; packageJsonPaths: Set<string> }> {
  const uniquePackages = new Map<string, { pkg: PackageInfo; packageJsonPaths: Set<string> }>()

  for (const pkg of packages) {
    const key = selectionKey(pkg.name, pkg.currentVersion, pkg.type, pkg.catalog)
    const existing = uniquePackages.get(key)
    if (existing) {
      existing.packageJsonPaths.add(pkg.packageJsonPath)
    } else {
      uniquePackages.set(key, {
        pkg,
        packageJsonPaths: new Set([pkg.packageJsonPath]),
      })
    }
  }

  return new Map(
    Array.from(uniquePackages.entries()).sort(([, a], [, b]) =>
      comparePackageNames(a.pkg.name, b.pkg.name)
    )
  )
}

export function createSelectionStates(
  packages: PackageInfo[],
  getCachedSummary: CachedSummaryFn,
  previousSelections?: Map<string, 'none' | 'range' | 'latest'>,
  includeUpToDate: boolean = true
): PackageSelectionState[] {
  // A package the cooldown emptied out is not outdated — every version newer than the
  // installed one is inside the window — but it is exactly what the run needs to be able
  // to show. It earns a row, marked `heldOnly` so the filters can keep it out of the way. So does
  // one with a fresh installed version: the audit may find a vulnerability in it.
  const relevantPackages = includeUpToDate
    ? packages
    : packages.filter((p) => p.isOutdated || p.heldByCooldown || p.installedInCooldown)
  const uniquePackages = deduplicatePackages(relevantPackages)

  return Array.from(uniquePackages.values()).map(({ pkg, packageJsonPaths }) => {
    // parseCurrentVersion / toComparableVersion preserve prerelease tags —
    // coerce would strip '-rc.3' and the upgrade would silently write ^1.0.0.
    const currentClean = parseCurrentVersion(pkg.currentVersion)?.version || pkg.currentVersion
    const rangeClean = toComparableVersion(pkg.rangeVersion) || pkg.rangeVersion
    const latestClean = toComparableVersion(pkg.latestVersion) || pkg.latestVersion
    const key = selectionKey(pkg.name, pkg.currentVersion, pkg.type, pkg.catalog)
    const previousSelection = previousSelections?.get(key) || 'none'
    const rangePatch = pkg.hasRangeUpdate
      ? findBlockingPatch(pkg.name, pkg.patchPins, rangeClean)
      : null
    const latestPatch = pkg.hasMajorUpdate
      ? findBlockingPatch(pkg.name, pkg.patchPins, latestClean)
      : null

    return {
      name: pkg.name,
      packageJsonPath: pkg.packageJsonPath,
      packageJsonPaths: Array.from(packageJsonPaths),
      currentVersionSpecifier: pkg.currentVersion,
      currentVersion: currentClean,
      rangeVersion: rangeClean,
      latestVersion: latestClean,
      selectedOption: previousSelection,
      hasRangeUpdate: pkg.hasRangeUpdate,
      hasMajorUpdate: pkg.hasMajorUpdate,
      type: pkg.type,
      catalog: pkg.catalog,
      catalogEntries: pkg.catalogEntries,
      catalogReferencedBy: pkg.catalogReferencedBy,
      deprecated: pkg.deprecated,
      enginesNode: pkg.enginesNode,
      heldByCooldown: pkg.heldByCooldown,
      heldUpgrades: pkg.heldUpgrades,
      heldMajors: pkg.heldMajors,
      notOffered: pkg.notOffered,
      installedInCooldown: pkg.installedInCooldown,
      patchHold:
        rangePatch || latestPatch
          ? {
              ...(rangePatch && { range: rangePatch }),
              ...(latestPatch && { latest: latestPatch }),
            }
          : undefined,
      heldOnly: !pkg.isOutdated && Boolean(pkg.heldByCooldown || pkg.installedInCooldown),
      vulnerability: getCachedSummary(pkg.name, pkg.currentVersion, pkg.type),
      allVersions: pkg.allVersions,
    }
  })
}

export function createUpgradeChoices(
  selectedStates: PackageSelectionState[],
  saveExact: boolean = false
): PackageUpgradeChoice[] {
  const choices: PackageUpgradeChoice[] = []
  selectedStates
    .filter((state) => state.selectedOption !== 'none')
    .forEach((state) => {
      const targetVersion =
        state.selectedOption === 'range' ? state.rangeVersion : state.latestVersion
      // Preserve the original range prefix (^/~) by default; --save-exact writes the bare version.
      const targetVersionWithPrefix = saveExact
        ? targetVersion
        : applyVersionPrefix(state.currentVersionSpecifier, targetVersion)

      const pathsToUpdate = state.packageJsonPaths || [state.packageJsonPath]
      pathsToUpdate.forEach((packageJsonPath) => {
        choices.push({
          name: state.name,
          packageJsonPath,
          dependencyType: state.type,
          upgradeType: state.selectedOption,
          targetVersion: targetVersionWithPrefix,
          currentVersionSpecifier: state.currentVersionSpecifier,
          catalog: state.catalog,
        })
      })
    })

  return choices
}

import type { PackageInfo } from '../../shared/types'
import { checkable, findHeldFixes, openNow, versionsOf } from './held-fix'
import type { KnownAdvisories } from './known-advisories'
import { worstFirst } from './severity'
import type { HeadlessVulnerability, VersionAdvisory } from './types'
import { isAffected, isUpgrade, upgradeClears } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

type Installed = ReadonlyMap<PackageInfo, string | undefined>

/** Every version of a package that the report says something about, the declared one aside. */
export function versionsInQuestion(pkg: PackageInfo, installed: string | undefined): string[] {
  const others = [
    ...(pkg.heldUpgrades ?? []),
    ...(pkg.heldMajors ?? []),
    ...checkable(pkg.notOffered),
    // So that there is always an answer about a newer version, if there is one.
    ...(pkg.newerVersions?.() ?? []).slice(-1),
  ]
  const { applied, rangeVersion, latestVersion } = pkg
  return [installed, applied, rangeVersion, latestVersion, ...versionsOf(others)].filter(
    (version) => version !== undefined
  )
}

/**
 * What to ask next: about every other newer version of the packages that nothing on offer fixes, so
 * that a fix is found wherever it is, and "nothing fixes it" is true.
 */
export function remainingQuestions(
  packages: PackageInfo[],
  known: KnownAdvisories,
  installed: Installed
): { name: string; versions: string[] }[] {
  return withHoles(packages, known, installed).flatMap(({ pkg, current, open }) => {
    // Without an answer to the first question there is none to a second one.
    const isAnswered = versionsInQuestion(pkg, current).every((one) => known.of(pkg.name, one))
    if (!isAnswered) return []
    const versions = possibleFixes(pkg, open, known, current)
    return versions.length > 0 ? [{ name: pkg.name, versions }] : []
  })
}

/**
 * The newer versions that may fix what nothing on offer does: without those that are known to have
 * every open hole.
 */
function possibleFixes(
  pkg: PackageInfo,
  counted: VulnerabilityInfo[],
  known: KnownAdvisories,
  installed: string | undefined
): string[] {
  const declared = pkg.applied ?? pkg.currentVersion
  const { heldUpgrades = [], heldMajors = [] } = pkg
  const offers = [
    pkg.rangeVersion,
    pkg.latestVersion,
    ...versionsOf([...heldUpgrades, ...heldMajors]),
  ]
  const isNewer = (version: string) => isUpgrade(declared, version, installed)
  if (offers.some((one) => isNewer(one) && known.of(pkg.name, one)?.length === 0)) return []
  const open = [...openNow(pkg, counted, known, installed)]
  return versionsOf(pkg.newerVersions?.() ?? []).filter(
    (version) =>
      isNewer(version) &&
      open.some((advisory) => !isAffected(version, advisory.vulnerable_versions))
  )
}

/**
 * The known vulnerabilities of each package, and which upgrade fixes them: the ones on offer, those
 * the release-age cooldown holds back, and those that are not offered, so that no fix is missed.
 *
 * Each package is matched on its own declared version, so lodash@^3 and lodash@^4 in two
 * workspaces never share advisories. Where the installed version is known it counts as well: it is
 * the one that runs. So does the one that --apply wrote, for when nothing says what is installed.
 * A version counts as fixed only when a registry was asked about it. Returns only the vulnerable
 * packages.
 */
export function summarizeVulnerabilities(
  packages: PackageInfo[],
  known: KnownAdvisories,
  installed: Installed = new Map()
): Map<PackageInfo, HeadlessVulnerability> {
  return new Map(
    withHoles(packages, known, installed).map(({ pkg, current, open }) => [
      pkg,
      summarize(pkg, open, known, current),
    ])
  )
}

/** The packages with an open advisory, their advisories and the installed version. */
function withHoles(
  packages: PackageInfo[],
  known: KnownAdvisories,
  installed: Installed
): { pkg: PackageInfo; current: string | undefined; open: VulnerabilityInfo[] }[] {
  return packages.flatMap((pkg) => {
    // One of the repo's own packages: what the registry has under that name is another one.
    if (pkg.unpublished) return []
    const current = installed.get(pkg)
    const open = openAdvisories(pkg, known, current)
    return open.length > 0 ? [{ pkg, current, open }] : []
  })
}

/** The advisories of every version that may be in use, the worst first. */
function openAdvisories(
  pkg: PackageInfo,
  known: KnownAdvisories,
  installed: string | undefined
): VulnerabilityInfo[] {
  const open = [pkg.currentVersion, pkg.applied, installed].flatMap(
    (version) => (version && known.of(pkg.name, version)) || []
  )
  return [...new Set(open)].sort(worstFirst)
}

function summarize(
  pkg: PackageInfo,
  open: VulnerabilityInfo[],
  known: KnownAdvisories,
  installed: string | undefined
): HeadlessVulnerability {
  const { currentVersion, rangeVersion, latestVersion } = pkg
  /** What still affects an upgrade target. Undefined when that isn't known. */
  const left = (target: string) => known.of(pkg.name, target)
  const fixes = (target: string) =>
    isUpgrade(currentVersion, target, installed) && left(target)?.length === 0
  const clears = (target: string, { vulnerable_versions: affected }: VulnerabilityInfo) =>
    left(target) !== undefined && upgradeClears(currentVersion, target, affected, installed)

  const targets = [
    ...versionsInQuestion(pkg, undefined),
    ...possibleFixes(pkg, open, known, installed),
  ]
  return {
    count: open.length,
    highestSeverity: open[0].severity,
    fixedByRange: fixes(rangeVersion),
    fixedByLatest: fixes(latestVersion),
    ...(targets.some((target) => left(target) === undefined) ? { fixUnknown: true } : {}),
    ...findHeldFixes(pkg, open, known, installed),
    advisories: open.map((advisory) => ({
      ...describeAdvisory(advisory),
      fixedByRange: clears(rangeVersion, advisory),
      fixedByLatest: clears(latestVersion, advisory),
    })),
  }
}

export function describeAdvisory({
  id,
  title,
  severity,
  url,
  vulnerable_versions: vulnerableVersions,
}: VulnerabilityInfo): VersionAdvisory {
  return { id, title, severity, url, vulnerableVersions }
}

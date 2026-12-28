import type { PackageInfo } from '../../shared/types'
import { checkable, findHeldFixes } from './held-fix'
import type { KnownAdvisories } from './known-advisories'
import { worstFirst } from './severity'
import type { HeadlessVulnerability, VersionAdvisory } from './types'
import { isUpgrade, upgradeClears } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

type Installed = ReadonlyMap<PackageInfo, string | undefined>

/** Every version of a package that the report says something about, the declared one aside. */
export function versionsInQuestion(pkg: PackageInfo, installed: string | undefined): string[] {
  const held = [...(pkg.heldUpgrades ?? []), ...(pkg.heldMajors ?? [])].map((one) => one.version)
  const beyond = checkable(pkg.notOffered).map((one) => one.version)
  const versions = [installed, pkg.applied, pkg.rangeVersion, pkg.latestVersion, ...held, ...beyond]
  return versions.filter((version) => version !== undefined)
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
  const result = new Map<PackageInfo, HeadlessVulnerability>()
  for (const pkg of packages) {
    // One of the repo's own packages: what the registry has under that name is another one.
    if (pkg.unpublished) continue
    const current = installed.get(pkg)
    const open = new Set(
      [pkg.currentVersion, pkg.applied, current].flatMap(
        (version) => (version && known.of(pkg.name, version)) || []
      )
    )
    if (open.size === 0) continue
    result.set(pkg, summarize(pkg, [...open].sort(worstFirst), known, current))
  }
  return result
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

  const targets = versionsInQuestion(pkg, undefined)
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

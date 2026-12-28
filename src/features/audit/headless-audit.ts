import type { PackageInfo } from '../../shared/types'
import { parseCurrentVersion } from '../../shared/versions'
import { findHeldFix } from './held-fix'
import type { KnownAdvisories } from './known-advisories'
import { worstFirst } from './severity'
import type { HeadlessVulnerability, VersionAdvisory } from './types'
import { upgradeClears } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

type Installed = ReadonlyMap<PackageInfo, string | undefined>

/** Every version of a package that the report says something about, the declared one aside. */
export function versionsInQuestion(pkg: PackageInfo, installed: string | undefined): string[] {
  const held = pkg.heldUpgrades?.map(({ version }) => version) ?? []
  const versions = [installed, pkg.applied, pkg.rangeVersion, pkg.latestVersion, ...held]
  return versions.filter((version) => version !== undefined)
}

/**
 * The known vulnerabilities of each package, and which upgrade fixes them: the ones on offer, and
 * those the release-age cooldown holds back, so that a fix that only has to wait is never missed.
 *
 * Each package is matched on its own declared version, so lodash@^3 and lodash@^4 in two
 * workspaces never share advisories. Where the installed version is known it counts as well: it is
 * the one that runs. A version counts as fixed only when a registry was asked about it. Returns
 * only the vulnerable packages.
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
    const open = new Set(known.of(pkg.name, pkg.currentVersion))
    for (const advisory of (current && known.of(pkg.name, current)) || []) open.add(advisory)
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
  /** What still affects an upgrade target. Undefined when that isn't known. */
  const left = (target: string) => known.of(pkg.name, target)
  // Going back to an older version than the installed one is no upgrade.
  const goesBack = (target: string) => installed !== undefined && isOlder(target, installed)
  const fixes = (target: string) => !goesBack(target) && left(target)?.length === 0
  const clears = (target: string, { vulnerable_versions }: VulnerabilityInfo) =>
    !goesBack(target) && left(target) !== undefined && upgradeClears(target, vulnerable_versions)

  const { rangeVersion, latestVersion } = pkg
  const targets = versionsInQuestion(pkg, undefined)
  const heldFix = findHeldFix(pkg, open, known)
  return {
    count: open.length,
    highestSeverity: open[0].severity,
    fixedByRange: fixes(rangeVersion),
    fixedByLatest: fixes(latestVersion),
    ...(targets.some((target) => left(target) === undefined) ? { fixUnknown: true } : {}),
    ...(heldFix ? { heldFix } : {}),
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

function isOlder(version: string, than: string): boolean {
  const [a, b] = [parseCurrentVersion(version), parseCurrentVersion(than)]
  return a !== null && b !== null && a.compare(b) < 0
}

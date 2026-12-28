import type { PackageInfo, VulnerabilitySeverity } from '../../shared/types'
import { findHeldFix } from './held-fix'
import { auditKey } from './per-version-audit'
import type { HeadlessAdvisory, HeadlessVulnerability } from './types'
import { upgradeClears } from './upgrade-clears'
import type { PackageVulnerabilities, VulnerabilityInfo } from './vulnerability-checker'

/**
 * Cross-reference the advisories for the currently-installed versions of `packages` against the
 * upgrade targets, and the versions the release-age cooldown holds back — so callers can state
 * whether upgrading actually *fixes* the issue, and never miss a fix that only has to wait.
 *
 * `prefetched` is the bulk advisory request (`fetchVulnerabilitiesPerVersion`, keyed by
 * `auditKey`), started by the caller from the dependency set before the registry fetch so it
 * overlaps instead of adding a round-trip. Each package is matched on its own declared version,
 * so lodash@^3 and lodash@^4 in two workspaces never share advisories. Best-effort: that request
 * swallows network errors and resolves to an empty map, so a failed audit never blocks the
 * report. Returns only the vulnerable packages, keyed by package.
 */
export async function auditVulnerabilities(
  packages: PackageInfo[],
  prefetched: Promise<Map<string, PackageVulnerabilities>>
): Promise<Map<PackageInfo, HeadlessVulnerability>> {
  const result = new Map<PackageInfo, HeadlessVulnerability>()
  if (packages.length === 0) return result

  const advisories = await prefetched
  if (advisories.size === 0) return result

  for (const pkg of packages) {
    const found = advisories.get(auditKey(pkg.name, pkg.currentVersion))
    if (!found || found.vulnerabilities.length === 0 || !found.highestSeverity) continue
    result.set(pkg, summarizeVulnerability(pkg, found.vulnerabilities, found.highestSeverity))
  }
  return result
}

function summarizeVulnerability(
  pkg: PackageInfo,
  vulnerabilities: VulnerabilityInfo[],
  highestSeverity: VulnerabilitySeverity
): HeadlessVulnerability {
  const advisories: HeadlessAdvisory[] = vulnerabilities.map((vuln) => ({
    id: vuln.id,
    title: vuln.title,
    severity: vuln.severity,
    url: vuln.url,
    vulnerableVersions: vuln.vulnerable_versions,
    fixedByRange: upgradeClears(pkg.currentVersion, pkg.rangeVersion, vuln.vulnerable_versions),
    fixedByLatest: upgradeClears(pkg.currentVersion, pkg.latestVersion, vuln.vulnerable_versions),
  }))

  const heldFix = findHeldFix(
    pkg,
    vulnerabilities.map((vuln) => vuln.vulnerable_versions)
  )

  return {
    count: advisories.length,
    highestSeverity,
    fixedByRange: advisories.every((advisory) => advisory.fixedByRange),
    fixedByLatest: advisories.every((advisory) => advisory.fixedByLatest),
    ...(heldFix ? { heldFix } : {}),
    advisories,
  }
}

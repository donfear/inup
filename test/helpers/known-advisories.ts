import {
  auditKey,
  KnownAdvisories,
  type PackageVulnerabilities,
  upgradeClears,
  type VulnerabilityInfo,
  versionsInQuestion,
} from '../../src/features/audit'
import type { PackageInfo } from '../../src/shared/types'

export const makeAdvisory = (
  id: number,
  vulnerable_versions: string,
  severity: VulnerabilityInfo['severity'] = 'high',
  title = `Hole ${id}`
): VulnerabilityInfo => ({
  id,
  title,
  severity,
  url: `https://github.com/advisories/GHSA-${id}`,
  vulnerable_versions,
})

/**
 * What a run knows after it asked about every version it has something to say on, given all the
 * advisories of each vulnerable package. With `asked` false only about the declared versions.
 */
export function knownFor(
  all: PackageInfo[],
  advisories: ReadonlyMap<PackageInfo, VulnerabilityInfo[]>,
  installed: ReadonlyMap<PackageInfo, string | undefined> = new Map(),
  asked = true
): KnownAdvisories {
  const declared: { name: string; version: string }[] = []
  const found = new Map<string, PackageVulnerabilities>()
  for (const pkg of all) {
    const { name, currentVersion } = pkg
    const more = asked ? versionsInQuestion(pkg, installed.get(pkg)) : []
    for (const version of [currentVersion, ...more]) {
      declared.push({ name, version })
      const vulnerabilities = (advisories.get(pkg) ?? []).filter(
        (one) => !upgradeClears(version, one.vulnerable_versions)
      )
      const highestSeverity = vulnerabilities[0]?.severity ?? null
      found.set(auditKey(name, version), { packageName: name, vulnerabilities, highestSeverity })
    }
  }
  return new KnownAdvisories(declared, found)
}

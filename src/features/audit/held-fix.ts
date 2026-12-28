import * as semver from 'semver'
import { formatAge } from '../../shared/duration'
import type { HeldFix, HeldUpgrade, VulnerabilitySeverity } from '../../shared/types'
import type { KnownAdvisories } from './known-advisories'
import { upgradeClears } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

/** What is on offer for a package, and what the release-age cooldown holds back. */
interface Upgrades {
  name: string
  rangeVersion: string
  latestVersion: string
  hasRangeUpdate: boolean
  hasMajorUpdate: boolean
  heldUpgrades?: HeldUpgrade[]
}

/**
 * The held version that fixes what nothing on offer fixes: of those with the fewest advisories the
 * lowest, which changes the least. `open` are the advisories to fix. One that clears only some of
 * them still counts, or a critical hole with a fix would go unmentioned because of a lesser one
 * without. Versions that `known` has nothing about are left out.
 */
export function findHeldFix(
  pkg: Upgrades,
  open: VulnerabilityInfo[],
  known: KnownAdvisories
): HeldFix | undefined {
  const clears = (version: string, { vulnerable_versions }: VulnerabilityInfo) =>
    known.of(pkg.name, version) !== undefined && upgradeClears(version, vulnerable_versions)

  let best: HeldFix | undefined
  for (const held of pkg.heldUpgrades ?? []) {
    const left = known.of(pkg.name, held.version)
    if (!left) continue
    const fixesMore = open.some((advisory) => {
      if (!clears(held.version, advisory)) return false
      if (pkg.hasRangeUpdate && clears(pkg.rangeVersion, advisory)) return false
      // A newer major that has the fix too is no reason to hide one in the declared range.
      const latestComesFirst = pkg.hasMajorUpdate && semver.lt(pkg.latestVersion, held.version)
      return !(latestComesFirst && clears(pkg.latestVersion, advisory))
    })
    // It may have a hole of its own.
    const cleared = open.length - left.length
    if (fixesMore && cleared > (best?.clears ?? 0)) best = { ...held, clears: cleared }
  }
  return best
}

/** A package with a known vulnerability whose fix is held back. */
export interface HeldFixNotice {
  name: string
  current: string // Raw specifier from package.json
  count: number // Known advisories
  highestSeverity: VulnerabilitySeverity
  heldFix: HeldFix
}

/**
 * The lines that say so: what is open, which version fixes it, what holds it back and how to take
 * it early. One entry per package and range, however many files declare it. Empty without any.
 */
export function describeHeldFixes(
  notices: HeldFixNotice[],
  cooldown: { minimumReleaseAge: number; source: string }
): string[] {
  if (notices.length === 0) return []
  const unique = new Map(notices.map((notice) => [`${notice.name}@${notice.current}`, notice]))
  const packages = new Set(notices.map((notice) => notice.name)).size
  const age = formatAge(cooldown.minimumReleaseAge)
  const lines = [
    `${packages} package(s) have a known vulnerability whose fix the release-age cooldown (${age}, from ${cooldown.source}) holds back:`,
  ]
  for (const { name, current, count, highestSeverity, heldFix } of unique.values()) {
    const fixes = heldFix.clears < count ? `, fixes ${heldFix.clears}` : ''
    const left =
      heldFix.eligibleInMinutes > 0 ? `, ${formatAge(heldFix.eligibleInMinutes)} left` : ''
    lines.push(
      `  ${name}  ${current} → ${heldFix.version}  [vuln: ${count} ${highestSeverity}${fixes}]  published ${formatAge(heldFix.ageMinutes)} ago${left}`,
      `    To take it now, ${heldFix.takeEarly}.`
    )
  }
  return lines
}

import * as semver from 'semver'
import { formatAge } from '../../shared/duration'
import type { HeldFix, HeldUpgrade, VulnerabilitySeverity } from '../../shared/types'
import { upgradeClears } from './upgrade-clears'

/** What is on offer for a package, and what the release-age cooldown holds back. */
interface Upgrades {
  currentVersion: string
  rangeVersion: string
  latestVersion: string
  hasRangeUpdate: boolean
  hasMajorUpdate: boolean
  heldUpgrades?: HeldUpgrade[]
}

/**
 * The held version that fixes what nothing on offer fixes: of those that clear the most advisories
 * the lowest, which changes the least. `vulnerableRanges` has the affected range of each advisory.
 * One that clears only some still counts, or a critical hole with a fix would go unmentioned
 * because of a lesser one without.
 */
export function findHeldFix(pkg: Upgrades, vulnerableRanges: string[]): HeldFix | undefined {
  const clears = (version: string, range: string) =>
    upgradeClears(pkg.currentVersion, version, range)
  let best: HeldFix | undefined
  for (const held of pkg.heldUpgrades ?? []) {
    const cleared = vulnerableRanges.filter((range) => clears(held.version, range))
    const fixesMore = cleared.some((range) => {
      if (pkg.hasRangeUpdate && clears(pkg.rangeVersion, range)) return false
      // A newer major that has the fix too is no reason to hide one in the declared range.
      const latestComesFirst = pkg.hasMajorUpdate && semver.lt(pkg.latestVersion, held.version)
      return !(latestComesFirst && clears(pkg.latestVersion, range))
    })
    if (fixesMore && cleared.length > (best?.clears ?? 0))
      best = { ...held, clears: cleared.length }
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

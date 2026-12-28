import * as semver from 'semver'
import { formatAge } from '../../shared/duration'
import type {
  HeldFix,
  HeldUpgrade,
  HeldVersion,
  PackageInfo,
  VulnerabilitySeverity,
  VulnerabilitySummary,
} from '../../shared/types'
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

/** A known vulnerability that leaves something to do which no upgrade does. */
export type CooldownNotice = {
  name: string
  current: string // Raw specifier from package.json
  count: number // Known advisories
  highestSeverity: VulnerabilitySeverity
} & (
  | { heldFix: HeldFix } // Take the version with the fix early
  | { heldFix?: undefined; installed: HeldVersion } // Go back from one that the cooldown would not have let in
)

/** The notice about `vulnerability`; none when an upgrade, or nobody yet, has to fix it. */
export function cooldownNotice(
  pkg: Pick<PackageInfo, 'name' | 'currentVersion' | 'installedInCooldown'>,
  vulnerability: Pick<VulnerabilitySummary, 'count' | 'highestSeverity' | 'heldFix'>
): CooldownNotice[] {
  const { count, highestSeverity, heldFix } = vulnerability
  const notice = { name: pkg.name, current: pkg.currentVersion, count, highestSeverity }
  if (heldFix) return [{ ...notice, heldFix }]
  return pkg.installedInCooldown ? [{ ...notice, installed: pkg.installedInCooldown }] : []
}

/**
 * The lines that say so: what is open, which version fixes it, what holds it back and how to take
 * it early, and then what no version fixes. One entry per package and range, however many files
 * declare it. Empty without any.
 */
export function describeCooldownNotices(
  notices: CooldownNotice[],
  { minimumReleaseAge, source }: { minimumReleaseAge: number; source: string }
): string[] {
  const unique = new Map(notices.map((notice) => [`${notice.name}@${notice.current}`, notice]))
  const cooldown = `the release-age cooldown (${formatAge(minimumReleaseAge)}, from ${source})`
  const packages = (of: CooldownNotice[]) =>
    `${new Set(of.map((notice) => notice.name)).size} package(s) have a known vulnerability`

  const held = [...unique.values()].filter((notice) => notice.heldFix !== undefined)
  const unfixed = [...unique.values()].filter((notice) => notice.heldFix === undefined)
  const lines: string[] = []
  if (held.length > 0) lines.push(`${packages(held)} whose fix ${cooldown} holds back:`)
  for (const { name, current, count, highestSeverity, heldFix } of held) {
    const fixes = heldFix.clears < count ? `, fixes ${heldFix.clears}` : ''
    const left =
      heldFix.eligibleInMinutes > 0 ? `, ${formatAge(heldFix.eligibleInMinutes)} left` : ''
    lines.push(
      `  ${name}  ${current} → ${heldFix.version}  [vuln: ${count} ${highestSeverity}${fixes}]  published ${formatAge(heldFix.ageMinutes)} ago${left}`,
      `    To take it now, ${heldFix.takeEarly}.`
    )
  }
  if (unfixed.length === 0) return lines
  if (held.length > 0) lines.push('')
  lines.push(
    `${packages(unfixed)} that no upgrade on offer fixes, in a version that is itself inside ${cooldown}:`
  )
  for (const { name, current, count, highestSeverity, installed } of unfixed) {
    const age = formatAge(installed.ageMinutes)
    lines.push(`  ${name}  ${current}  [vuln: ${count} ${highestSeverity}]  published ${age} ago`)
  }
  lines.push('Consider an older version until there is a fix.')
  return lines
}

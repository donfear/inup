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
import type { KnownAdvisories } from './known-advisories'
import { isUpgrade, upgradeClears } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

/** What is on offer for a package, and what the release-age cooldown holds back. */
interface Upgrades {
  name: string
  currentVersion: string
  rangeVersion: string
  latestVersion: string
  hasRangeUpdate: boolean
  hasMajorUpdate: boolean
  heldUpgrades?: HeldUpgrade[]
  applied?: string
}

/**
 * The held version that fixes what nothing on offer fixes, nor the upgrade that was just written:
 * of those with the fewest advisories the lowest, which changes the least. `open` are the advisories
 * to fix. One that clears only some of them still counts, or a critical hole with a fix would go
 * unmentioned because of a lesser one without. Versions that `known` has nothing about are left out,
 * and so are those older than the `installed` one.
 */
export function findHeldFix(
  pkg: Upgrades,
  open: VulnerabilityInfo[],
  known: KnownAdvisories,
  installed?: string
): HeldFix | undefined {
  const current = pkg.applied ?? pkg.currentVersion
  const clears = (version: string, { vulnerable_versions: affected }: VulnerabilityInfo) =>
    known.of(pkg.name, version) !== undefined &&
    upgradeClears(pkg.currentVersion, version, affected, installed)

  let best: HeldFix | undefined
  for (const held of pkg.heldUpgrades ?? []) {
    const left = known.of(pkg.name, held.version)
    if (!left || !isUpgrade(current, held.version, installed)) continue
    const fixesMore = open.some((advisory) => {
      if (!clears(held.version, advisory)) return false
      if (pkg.applied && clears(pkg.applied, advisory)) return false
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

/**
 * A known vulnerability that leaves something to do which no upgrade does: take the version with the
 * fix early, or go back from one that the cooldown would not have let in. `verdict` says what is
 * known of the versions newer than that one, if there are any.
 */
export type CooldownNotice = {
  name: string
  current: string // Raw specifier from package.json
  count: number // Known advisories
  highestSeverity: VulnerabilitySeverity
} & (
  | { heldFix: HeldFix; heldVersions: number }
  | { heldFix?: undefined; installed: HeldVersion; verdict?: string }
)

type Subject = Pick<
  PackageInfo,
  | 'name'
  | 'currentVersion'
  | 'latestVersion'
  | 'majorIgnored'
  | 'heldByCooldown'
  | 'installedInCooldown'
>
type Vulnerability = Pick<
  VulnerabilitySummary,
  'count' | 'highestSeverity' | 'heldFix' | 'heldFixUnknown'
> & { fixedByLatest?: boolean; fixUnknown?: true }

/** The notice about `vulnerability`; none when an upgrade, or nobody yet, has to fix it. */
export function cooldownNotice(pkg: Subject, vulnerability: Vulnerability): CooldownNotice[] {
  const { name, currentVersion: current, installedInCooldown: installed, heldByCooldown } = pkg
  const { count, highestSeverity, heldFix } = vulnerability
  const notice = { name, current, count, highestSeverity }
  if (heldFix) return [{ ...notice, heldFix, heldVersions: heldByCooldown?.count ?? 1 }]
  return installed ? [{ ...notice, installed, verdict: verdictOnNewer(pkg, vulnerability) }] : []
}

function verdictOnNewer(
  { latestVersion, majorIgnored, heldByCooldown }: Subject,
  { fixedByLatest, fixUnknown, heldFixUnknown }: Vulnerability
): string | undefined {
  if (majorIgnored && fixedByLatest)
    return `fixed by ${latestVersion}, which ignoreMajor holds back`
  if (!heldByCooldown) return undefined
  const { version } = heldByCooldown
  return fixUnknown || heldFixUnknown
    ? `not checked whether ${version}, which is held back, fixes it`
    : `not fixed by ${version}, which is held back`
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
  for (const { name, current, count, highestSeverity, heldFix, heldVersions } of held) {
    const fixes = heldFix.clears < count ? `, fixes ${heldFix.clears}` : ''
    const left =
      heldFix.eligibleInMinutes > 0 ? `, ${formatAge(heldFix.eligibleInMinutes)} left` : ''
    const more = heldVersions > 1 ? ` (+${heldVersions - 1} more held)` : ''
    lines.push(
      `  ${name}  ${current} → ${heldFix.version}  [vuln: ${count} ${highestSeverity}${fixes}]  published ${formatAge(heldFix.ageMinutes)} ago${left}${more}`,
      `    To take it now, ${heldFix.takeEarly}.`
    )
  }
  if (unfixed.length === 0) return lines
  if (held.length > 0) lines.push('')
  lines.push(
    `${packages(unfixed)} that no upgrade on offer fixes, in a version that is itself inside ${cooldown}:`
  )
  for (const { name, current, count, highestSeverity, installed, verdict } of unfixed) {
    const vuln = `[vuln: ${count} ${highestSeverity}${verdict ? ` → ${verdict}` : ''}]`
    const age = formatAge(installed.ageMinutes)
    lines.push(`  ${name}  ${current}  ${vuln}  published ${age} ago`)
  }
  lines.push('Consider an older version until there is a fix.')
  return lines
}

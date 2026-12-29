import * as semver from 'semver'
import { formatAge } from '../../shared/duration'
import { describeNotOffered } from '../../shared/offers'
import type {
  FixedAdvisories,
  HeldFix,
  HeldUpgrade,
  HeldVersion,
  IgnoredFix,
  NotOffered,
  NotOfferedFix,
  PackageInfo,
  VulnerabilitySeverity,
  VulnerabilitySummary,
} from '../../shared/types'
import { findRangeTargetVersion } from '../../shared/versions'
import type { KnownAdvisories } from './known-advisories'
import { isUpgrade } from './upgrade-clears'
import type { VulnerabilityInfo } from './vulnerability-checker'

/** What is on offer for a package, and what the release-age cooldown holds back. */
interface Upgrades {
  name: string
  currentVersion: string
  rangeVersion: string
  latestVersion: string
  hasRangeUpdate: boolean
  hasMajorUpdate: boolean
  majorIgnored?: boolean
  heldUpgrades?: HeldUpgrade[]
  heldMajors?: HeldVersion[]
  newerVersions?: () => NotOffered[]
  applied?: string
}

/**
 * The versions that fix what nothing on offer fixes: `heldFix` only has to wait, `ignoredFix` is one
 * that ignoreMajor rules out as well, `notOfferedFix` one that is not offered at all. Each is the
 * lowest of those with the fewest advisories, which changes the least. One that has some itself still
 * counts when they are fewer than the package has now, or a critical hole with a fix would go
 * unmentioned because of a lesser one without. Of the ones that are not offered, those that the
 * declared range reaches come first, and then those that are not deprecated.
 *
 * `counted` are the advisories the report counts, which after an upgrade has those from before it
 * too. Versions that `known` has nothing about are left out, and so are those older than the
 * `installed` one.
 */
export function findHeldFixes(
  pkg: Upgrades,
  counted: VulnerabilityInfo[],
  known: KnownAdvisories,
  installed?: string
): { heldFix?: HeldFix; ignoredFix?: IgnoredFix; notOfferedFix?: NotOfferedFix } {
  const declared = pkg.applied ?? pkg.currentVersion
  const of = (version: string) => known.of(pkg.name, version)
  const now = openNow(pkg, counted, known, installed)

  const find = <T extends { version: string }>(
    held: T[] = [],
    others: string[],
    isEnough = (other: string, version: string) => !isUpgrade(version, other)
  ) => {
    let best: (T & FixedAdvisories) | undefined
    let fewest = now.size
    for (const candidate of held) {
      const { version } = candidate
      const left = of(version)
      if (!left || left.length >= fewest || !isUpgrade(declared, version, installed)) continue
      // An upgrade that leaves nothing open that this one fixes, old advisory or new, is the better
      // one. Unless it is newer: that is no reason to hide a fix that changes less.
      const isNoBetter = others.some(
        (other) =>
          isUpgrade(declared, other, installed) &&
          isEnough(other, version) &&
          of(other)?.every((advisory) => left.includes(advisory))
      )
      if (isNoBetter) continue
      const clears = counted.filter((advisory) => !left.includes(advisory)).length
      const adds = left.filter((advisory) => !counted.includes(advisory)).length
      best = { ...candidate, clears, ...(adds > 0 ? { adds } : {}) }
      fewest = left.length
    }
    return best
  }

  const { rangeVersion, latestVersion } = pkg
  const offers = pkg.hasRangeUpdate ? [rangeVersion] : []
  const heldFix = find(pkg.heldUpgrades, pkg.hasMajorUpdate ? [...offers, latestVersion] : offers)
  const nearer = [...offers, latestVersion, ...(heldFix ? [heldFix.version] : [])]
  const ignoredFix = find(pkg.heldMajors, nearer)

  // The ones that are offered, now or later, and the rest.
  const { heldUpgrades = [], heldMajors = [], newerVersions = () => [] } = pkg
  const told = [rangeVersion, latestVersion, ...versionsOf(heldUpgrades), ...versionsOf(heldMajors)]
  const inRange = (version: string) => findRangeTargetVersion(declared, [version]) !== null
  const preferred = ({ version, deprecated }: NotOffered) =>
    (inRange(version) ? 0 : 2) + (deprecated ? 1 : 0)
  // Only one with fewer advisories than are open now can be a fix. Each is ranked once, and only
  // then sorted: a comparison of its own for each pair would read its range again and again.
  const ranked = newerVersions()
    .filter(
      ({ version }) => !told.includes(version) && (of(version)?.length ?? now.size) < now.size
    )
    .map((one) => ({ one, rank: preferred(one) }))
    .sort((a, b) => a.rank - b.rank)
  const notOfferedFix = find(
    ranked.map(({ one }) => one),
    [...nearer, ...versionsOf(ignoredFix ? [ignoredFix] : [])],
    () => true
  )
  return {
    ...(heldFix ? { heldFix } : {}),
    ...(ignoredFix ? { ignoredFix } : {}),
    ...(notOfferedFix ? { notOfferedFix } : {}),
  }
}

export const versionsOf = (all: { version: string }[]) => all.map(({ version }) => version)

/** The advisories of what was just written, or else declared, and of what is `installed`. */
export function openNow(
  { name, currentVersion, applied }: Pick<Upgrades, 'name' | 'currentVersion' | 'applied'>,
  counted: VulnerabilityInfo[],
  known: KnownAdvisories,
  installed: string | undefined
): Set<VulnerabilityInfo> {
  const declared = known.of(name, applied ?? currentVersion) ?? counted
  return new Set([...declared, ...((installed && known.of(name, installed)) || [])])
}

/** Without the prereleases: npm says nothing about their advisories, which is not that there are none. */
export function checkable(notOffered: NotOffered[] = []): NotOffered[] {
  return notOffered.filter(({ version }) => semver.prerelease(version) === null)
}

/**
 * The one of the versions that are not offered that fixes everything within the declared range. Next
 * to an update that leaves the range it is worth a word: it changes less.
 */
export function unofferedFixInRange(
  declared: string,
  notOffered: NotOffered[] | undefined,
  isFix: (version: string) => boolean
): NotOffered | undefined {
  return notOffered?.find(
    ({ version }) => isFix(version) && findRangeTargetVersion(declared, [version]) !== null
  )
}

/**
 * What a held version does about the `count` advisories of a package. It "fixes it" only when it has
 * no known advisory at all.
 */
export function describeFix({ clears, adds }: FixedAdvisories, count: number): string {
  if (clears === count && !adds) return 'fixes it'
  return `fixes ${clears}${adds ? `, has ${adds} of its own` : ''}`
}

/** The fix that waiting doesn't bring, and what keeps it out; undefined when there is none. */
export function fixOutOfReach(
  { latestVersion, majorIgnored }: Pick<PackageInfo, 'latestVersion' | 'majorIgnored'>,
  { count, fixedByLatest, ignoredFix, notOfferedFix }: Vulnerability
): string | undefined {
  if (majorIgnored && fixedByLatest) {
    return `fixed by ${latestVersion}, which ignoreMajor holds back`
  }
  const fix = ignoredFix ?? notOfferedFix
  if (!fix) return undefined
  const why =
    'reason' in fix ? `is ${describeNotOffered(fix)}` : 'ignoreMajor and the cooldown hold back'
  const version = `${fix.version}, which ${why}`
  const does = describeFix(fix, count)
  return does === 'fixes it' ? `fixed by ${version}` : `${version}, ${does}`
}

/**
 * A known vulnerability that leaves something to do which no upgrade does: take the version with the
 * fix early, or go back from one that the cooldown would not have let in. `verdict` says what is
 * known of the versions newer than that one, if there are any, and `beyond` which version does more
 * than the held fix, if waiting doesn't bring it.
 */
export type CooldownNotice = {
  name: string
  current: string // Raw specifier from package.json
  count: number // Known advisories
  highestSeverity: VulnerabilitySeverity
} & (
  | { heldFix: HeldFix; heldVersions: number; beyond?: string }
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
  'count' | 'highestSeverity' | 'heldFix' | 'heldFixUnknown' | 'ignoredFix' | 'notOfferedFix'
> & { fixedByLatest?: boolean; fixUnknown?: true }

/** The notice about `vulnerability`; none when an upgrade, or nobody yet, has to fix it. */
export function cooldownNotice(pkg: Subject, vulnerability: Vulnerability): CooldownNotice[] {
  const { name, currentVersion: current, installedInCooldown: installed, heldByCooldown } = pkg
  const { count, highestSeverity, heldFix } = vulnerability
  const notice = { name, current, count, highestSeverity }
  if (heldFix) {
    const { ignoredFix, notOfferedFix } = vulnerability
    const beyond = (ignoredFix ?? notOfferedFix) && fixOutOfReach(pkg, vulnerability)
    return [{ ...notice, heldFix, heldVersions: heldByCooldown?.count ?? 1, beyond }]
  }
  return installed ? [{ ...notice, installed, verdict: verdictOnNewer(pkg, vulnerability) }] : []
}

function verdictOnNewer(pkg: Subject, vulnerability: Vulnerability): string | undefined {
  const beyond = fixOutOfReach(pkg, vulnerability)
  if (beyond || !pkg.heldByCooldown) return beyond
  const { version } = pkg.heldByCooldown
  return vulnerability.fixUnknown || vulnerability.heldFixUnknown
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
  for (const { name, current, count, highestSeverity, heldFix, heldVersions, beyond } of held) {
    const does = describeFix(heldFix, count)
    const left =
      heldFix.eligibleInMinutes > 0 ? `, ${formatAge(heldFix.eligibleInMinutes)} left` : ''
    const more = heldVersions > 1 ? ` (+${heldVersions - 1} more held)` : ''
    lines.push(
      `  ${name}  ${current} → ${heldFix.version}  [vuln: ${count} ${highestSeverity}${does === 'fixes it' ? '' : `, ${does}`}${beyond ? `; ${beyond}` : ''}]  published ${formatAge(heldFix.ageMinutes)} ago${left}${more}`,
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

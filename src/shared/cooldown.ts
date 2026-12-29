import semver from 'semver'
import { isPackageIgnored } from './config'
import type {
  CooldownHold,
  HeldVersion,
  InstallReleaseAge,
  ReleaseAgeExcludeSetting,
} from './types/domain'
import {
  buildRangeCandidates,
  findRangeTargetVersion,
  highestOverallVersion,
  type OfferedVersions,
  type ParsedVersions,
  partitionVersionsByReleaseAge,
  type WithheldVersion,
} from './versions'

/**
 * Shared vocabulary for the release-age cooldown's *reporting* side.
 *
 * The gate itself lives in the detector; what lives here is how a hold is described once it
 * has happened. Three surfaces ask about holds — the picker header, the `--json` summary and
 * the plain report — and each previously counted them its own way. A cooldown is a security
 * control, so "how many packages are being held back" must mean exactly one thing everywhere.
 */

/** The minimal shape every surface needs from a scanned package. */
export interface CooldownHoldable {
  name: string
  isOutdated: boolean
  heldByCooldown?: CooldownHold
}

/** Same object, with the hold narrowed to non-optional. */
export type Held<T extends { heldByCooldown?: CooldownHold }> = T & { heldByCooldown: CooldownHold }

/**
 * The packages a hold applies to, narrowed so callers never re-check a value already
 * guaranteed present. Order is preserved: each entry names a distinct declaration site.
 */
export function packagesWithHolds<T extends { heldByCooldown?: CooldownHold }>(
  packages: readonly T[]
): Array<Held<T>> {
  return packages.filter((pkg): pkg is Held<T> => pkg.heldByCooldown !== undefined)
}

/**
 * How many packages have something held back, counted by unique NAME rather than by entry.
 *
 * The scan yields one entry per (package, file, dependency type), so a workspace repo
 * depending on the same package five times would otherwise report "5 held" for a single
 * withheld release. This is a risk count: one package is one thing to think about.
 *
 * `hiddenOnly` narrows to packages that are not outdated — the ones with no row of their own
 * in the picker, because every version newer than the installed one is inside the window.
 * Partially-held packages do get a row (and a `[HELD]` badge), so counting them in a header
 * that exists to surface the invisible ones would double-report them.
 */
export function countHeldPackages(
  packages: readonly CooldownHoldable[],
  { hiddenOnly = false }: { hiddenOnly?: boolean } = {}
): number {
  const names = new Set<string>()
  for (const pkg of packages) {
    if (pkg.heldByCooldown === undefined) continue
    if (hiddenOnly && pkg.isOutdated) continue
    names.add(pkg.name)
  }
  return names.size
}

/**
 * Describe a set of withheld versions as the single hold a user is shown.
 *
 * Reports the NEWEST withheld version: that is what would have been offered, and the thing
 * they need to know is being deliberately held back. Returns undefined for an empty set so
 * "nothing was held" stays representable without a sentinel.
 */
export function buildCooldownHold(
  withheld: readonly WithheldVersion[],
  now: number,
  minimumReleaseAgeMinutes: number
): CooldownHold | undefined {
  const newest = withheld[0]
  if (!newest) return undefined
  return {
    ...describeHeldVersion(newest, now, minimumReleaseAgeMinutes),
    count: withheld.length,
  }
}

function describeHeldVersion(
  { version, publishedAt }: WithheldVersion,
  now: number,
  minimumReleaseAgeMinutes: number
): HeldVersion {
  // Clamped: a registry clock ahead of ours yields a future publish time, which is
  // withheld correctly but would otherwise report a negative age.
  const ageMinutes = Math.max(0, Math.floor((now - Date.parse(publishedAt)) / 60_000))
  return {
    version,
    publishedAt,
    ageMinutes,
    // Rounded UP: reporting "0m left" for something still being withheld would contradict
    // the hold it is attached to.
    eligibleInMinutes: Math.max(0, Math.ceil(minimumReleaseAgeMinutes - ageMinutes)),
  }
}

/**
 * What a user has to add, and where, to get `held` before the cooldown lets it through. Two lists
 * when the package manager has a cooldown of its own (`install`) that would refuse the version.
 */
export function takeEarlyHint(
  name: string,
  held: Pick<HeldVersion, 'version' | 'ageMinutes'>,
  setting: ReleaseAgeExcludeSetting,
  install?: InstallReleaseAge
): string {
  const settings = [setting]
  if (install && refusesInstall(name, held, install)) settings.push(install.excludeSetting)
  const places = settings.map(
    ({ key, file, takesVersions }) =>
      `"${takesVersions ? `${name}@${held.version}` : name}" to ${key} in ${file}`
  )
  return `add ${places.join(' and ')}`
}

function refusesInstall(
  name: string,
  { version, ageMinutes }: Pick<HeldVersion, 'version' | 'ageMinutes'>,
  { minutes, exclude }: InstallReleaseAge
): boolean {
  if (ageMinutes >= minutes) return false
  const exemption = releaseAgeExemption(name, exclude)
  return exemption !== 'all' && !exemption.some((range) => semver.satisfies(version, range))
}

/**
 * What a `minimumReleaseAgeExclude` list exempts of package `name`: every version (`'all'`), or
 * only those in the semver ranges returned (none: an empty list). An entry is a name or glob, on
 * its own or followed by versions, as pnpm, Yarn and Bun write them: `webpack@4.47.0 || 5.102.1`.
 * `!name` takes a package back out, whatever else in the list matches it.
 */
export function releaseAgeExemption(name: string, entries: readonly string[]): 'all' | string[] {
  const ranges: string[] = []
  let all = false
  for (const entry of entries) {
    if (entry.startsWith('!')) {
      if (isPackageIgnored(name, [entry.slice(1)])) return []
      continue
    }
    // Past index 0, where an `@` only starts a scope.
    const at = entry.lastIndexOf('@')
    const [pattern, range] = at > 0 ? [entry.slice(0, at), entry.slice(at + 1)] : [entry, null]
    if (!isPackageIgnored(name, [pattern])) continue
    if (range === null) all = true
    // `name@` lost its version. As a semver range, '' would be every version.
    else if (range.trim() !== '') ranges.push(range)
  }
  return all ? 'all' : ranges
}

/** Publish times without the exempt versions: a version with no known time is never withheld. */
function withoutExempt(
  publishTimes: ParsedVersions['publishTimes'],
  exemptRanges: readonly string[]
): ParsedVersions['publishTimes'] {
  if (!publishTimes || exemptRanges.length === 0) return publishTimes
  return Object.fromEntries(
    Object.entries(publishTimes).filter(
      ([version]) => !exemptRanges.some((range) => semver.satisfies(version, range))
    )
  )
}

/** Which of `versions` are inside the window. */
export function versionsInCooldown(
  versions: string[],
  publishTimes: ParsedVersions['publishTimes'],
  {
    minimumReleaseAgeMinutes,
    exemptRanges = [],
  }: Pick<CooldownContext, 'minimumReleaseAgeMinutes' | 'exemptRanges'>
): Set<string> {
  const times = withoutExempt(publishTimes, exemptRanges)
  const { withheld } = partitionVersionsByReleaseAge(versions, times, minimumReleaseAgeMinutes)
  return new Set(withheld.map(({ version }) => version))
}

/** Inputs the cooldown needs about the dependency the packument is being resolved for. */
export interface CooldownContext {
  /** Minutes a version must have been public. `<= 0` disables the policy. */
  minimumReleaseAgeMinutes: number
  /** The installed version, or null when the specifier could not be parsed. */
  installed: semver.SemVer | null
  /** Raw specifier, used as the effective latest when nothing at all is old enough. */
  specifier: string
  /** Semver ranges of versions exempt from the policy (see `releaseAgeExemption`). */
  exemptRanges?: readonly string[]
  /** Versions the config rules out (ignoreMajor), even where the range has them: not a hold. */
  neverOffered?: (version: string) => boolean
  /** Injected for determinism in tests. */
  now?: number
}

export interface CooldownDecision {
  /** The packument as the rest of the pipeline may see it: withheld versions removed. */
  data: OfferedVersions
  /** What to tell the user, or undefined when nothing reachable was withheld. */
  held?: CooldownHold
  /** Every version `held` counts, the lowest first. */
  heldUpgrades?: HeldVersion[]
  /** The withheld versions that `neverOffered` rules out as well, the lowest first. */
  heldMajors?: HeldVersion[]
  /** The installed version, when it is itself inside the window. */
  installed?: HeldVersion
  /** Versions withheld across BOTH channels — the gate's own count, for diagnostics. */
  withheldTotal: number
}

/**
 * Enforce the release-age cooldown on one packument.
 *
 * Versions published more recently than the window are treated as if they don't exist yet,
 * so nothing downstream — picker, report or `--apply` — can select one. Freshly published
 * versions are the ones most likely to be a compromised release nobody has caught yet.
 *
 * Pure, and deliberately so: this is the whole of the policy, testable without a registry,
 * a detector or a clock.
 *
 * Both channels are GATED. Filtering only the stable pool would let a prerelease published
 * minutes ago through for anyone on the prerelease channel — the same attack, one channel
 * over. Only the channel this dependency can actually reach is REPORTED, because naming a
 * prerelease as "held back" from a stable install invents an upgrade that was never on offer.
 *
 * The effective latest is recomputed on the channel the original latest came from, so a
 * package with stable publishes never falls back onto a prerelease just because its recent
 * stable releases are inside the window. For somebody on a prerelease it is the newest of both.
 * When nothing is left, the installed version becomes the effective latest: "nothing to upgrade
 * to (yet)".
 */
export function applyReleaseAgeCooldown(
  parsed: OfferedVersions,
  {
    minimumReleaseAgeMinutes,
    installed,
    specifier,
    exemptRanges = [],
    neverOffered = () => false,
    now = Date.now(),
  }: CooldownContext
): CooldownDecision {
  if (minimumReleaseAgeMinutes <= 0) return { data: parsed, withheldTotal: 0 }

  const publishTimes = withoutExempt(parsed.publishTimes, exemptRanges)
  const stable = partitionVersionsByReleaseAge(
    parsed.allVersions,
    publishTimes,
    minimumReleaseAgeMinutes,
    now
  )
  // undefined (not an empty partition) exactly when the packument carried no prerelease pool,
  // so the absent-vs-present distinction survives into the returned data.
  const prerelease = parsed.prereleaseVersions
    ? partitionVersionsByReleaseAge(
        parsed.prereleaseVersions,
        publishTimes,
        minimumReleaseAgeMinutes,
        now
      )
    : undefined

  const { taggedPrerelease } = parsed
  const tagged = partitionVersionsByReleaseAge(
    taggedPrerelease ? [taggedPrerelease] : [],
    publishTimes,
    minimumReleaseAgeMinutes,
    now
  )

  const withheldPrerelease = [...tagged.withheld, ...(prerelease?.withheld ?? [])]
  const withheldTotal = stable.withheld.length + withheldPrerelease.length
  if (withheldTotal === 0) return { data: parsed, withheldTotal: 0 }

  const installedFallback = installed?.version || specifier
  const onPrerelease = (installed?.prerelease.length ?? 0) > 0
  const channel = semver.prerelease(parsed.latestVersion) !== null ? prerelease : stable
  const newestLeft = onPrerelease
    ? (tagged.eligible[0] ?? highestOverallVersion(stable.eligible, prerelease?.eligible))
    : channel?.eligible[0]
  const effectiveLatest = newestLeft ?? installedFallback

  // What the range column would offer now, and what it would offer without the cooldown.
  const rangeTarget = (versions: string[], prereleases?: string[]) =>
    findRangeTargetVersion(
      specifier,
      buildRangeCandidates(installed, versions, prereleases).filter((one) => !neverOffered(one))
    )
  const rangeOffer = rangeTarget(stable.eligible, prerelease?.eligible)
  const rangeWithoutCooldown = rangeTarget(parsed.allVersions, parsed.prereleaseVersions)

  // Only channels this dependency can reach are REPORTED (gating above covers both), and
  // only versions that would be offered: newer than the latest on offer, or newer than what
  // the declared range gets. A fresh backport on an older line — 8.57.1 published today while
  // the project is on ^9.11.0 — was withheld, but it was never going to be offered, and
  // announcing it as held back raises a false alarm on a control whose whole value is that its
  // alarms mean something. For a project on ^8.57.0 the same release is its next upgrade.
  const reachable = onPrerelease ? [...stable.withheld, ...withheldPrerelease] : stable.withheld
  // Never below the installed version: when that is fresh itself, all that is old enough to offer
  // may be older. Without either (a tag like `latest`) there is nothing to compare against, so
  // nothing is filtered out rather than silently dropping every hold.
  const [floor] = semver.rsort(
    [installed?.version, effectiveLatest].filter((v): v is string => semver.valid(v) !== null)
  )
  const reportable = reachable
    .filter(({ version }) => {
      if (rangeWithoutCooldown !== null && semver.lte(version, rangeWithoutCooldown)) {
        return semver.gt(version, rangeOffer ?? (installed as semver.SemVer))
      }
      return (floor === undefined || semver.gt(version, floor)) && !neverOffered(version)
    })
    .sort((a, b) => semver.rcompare(a.version, b.version))
  // Waiting doesn't bring these. But one may be the only fix of a vulnerability, and then a report
  // that has never heard of it would say that there is none.
  const ruledOut = reachable
    .filter(({ version }) => neverOffered(version))
    .sort((a, b) => semver.compare(a.version, b.version))

  const freshInstalled = [...stable.withheld, ...withheldPrerelease].find(
    ({ version }) => version === installed?.version
  )

  return {
    data: {
      ...parsed,
      latestVersion: effectiveLatest,
      allVersions: stable.eligible,
      prereleaseVersions: prerelease?.eligible,
      taggedPrerelease: tagged.eligible[0],
    },
    held: buildCooldownHold(reportable, now, minimumReleaseAgeMinutes),
    heldUpgrades: reportable
      .map((entry) => describeHeldVersion(entry, now, minimumReleaseAgeMinutes))
      .reverse(),
    heldMajors: ruledOut.map((entry) => describeHeldVersion(entry, now, minimumReleaseAgeMinutes)),
    installed: freshInstalled && describeHeldVersion(freshInstalled, now, minimumReleaseAgeMinutes),
    withheldTotal,
  }
}

import { countHeldPackages, type Held, packagesWithHolds } from '../../shared/cooldown'
import { formatAge } from '../../shared/duration'
import { describeNotOffered, notOfferedLines } from '../../shared/offers'
import { comparePackageNames } from '../../shared/package-names'
import type { CooldownHold, HeldVersion, PackageInfo } from '../../shared/types'
import { isBreakingUpgrade, toComparableVersion } from '../../shared/versions'
import {
  type AuditFailure,
  auditKey,
  type CooldownNotice,
  checkable,
  cooldownNotice,
  describeAdvisory,
  describeCooldownNotices,
  describeFix,
  fixOutOfReach,
  type HeadlessVulnerability,
  isUpgrade,
  type KnownAdvisories,
  unofferedFixInRange,
  type VersionAdvisory,
} from '../audit'
import type { ReleaseHistory } from '../changelog'
import {
  type SkippedDependency,
  type UnreadableFolder,
  type UnreadableManifest,
  uncheckedSummary,
} from '../upgrade'
import {
  type ApplyTarget,
  HEADLESS_SCHEMA_VERSION,
  type HeadlessCooldownHold,
  type HeadlessCooldownStatus,
  type HeadlessFailedLookup,
  type HeadlessNotInstalled,
  type HeadlessNotOffered,
  type HeadlessReport,
  type HeadlessReportEntry,
  type NoUpdateReason,
} from './types'

type VulnerabilityMap = Map<PackageInfo, HeadlessVulnerability>

/** The first five of a list and a count of the rest, for a line that names packages. */
export function upToFive(names: string[]): string {
  const more = names.length > 5 ? ` (+${names.length - 5} more)` : ''
  return `${names.slice(0, 5).join(', ')}${more}`
}

/** Unique names of the packages whose registry lookup failed, in scan order. */
export function failedLookupNames(all: PackageInfo[]): string[] {
  return [...new Set(all.filter((pkg) => pkg.lookupFailed).map((pkg) => pkg.name))]
}

/** What a run found out besides the packages themselves. */
export interface HeadlessRunFindings {
  cooldown?: HeadlessCooldownStatus | null
  /** Each registry that did not answer about the declared versions it serves. */
  auditFailures?: AuditFailure[]
  unreadable?: UnreadableManifest[]
  unreadableFolders?: UnreadableFolder[]
  /** The declarations that were not checked because of what they say. */
  skipped?: SkippedDependency[]
  /** The names the ignore list left out. */
  ignored?: string[]
  changelogs?: ReleaseHistory[]
  /** The files whose versions are written without an install. */
  notInstalled?: HeadlessNotInstalled[]
  /** What the registries said about the versions they were asked about. */
  known?: KnownAdvisories
  /** The version in node_modules of each package it was looked up for, where there is one. */
  installed?: ReadonlyMap<PackageInfo, string | undefined>
}

/** The vulnerable packages that no upgrade fixes, but the user can do something about. */
export function cooldownNotices(vulnerabilities: VulnerabilityMap): CooldownNotice[] {
  return [...vulnerabilities].flatMap(([pkg, vulnerability]) => cooldownNotice(pkg, vulnerability))
}

/** The vulnerable packages with nothing to upgrade to, and what keeps the fix away. */
function withoutUpdate(
  all: PackageInfo[],
  vulnerabilities: VulnerabilityMap
): Array<{ pkg: PackageInfo; vulnerability: HeadlessVulnerability; reason: NoUpdateReason }> {
  return all.flatMap((pkg) => {
    const vulnerability = vulnerabilities.get(pkg)
    if (!vulnerability || pkg.isOutdated) return []
    return { pkg, vulnerability, reason: reasonFor(pkg, vulnerability) }
  })
}

function reasonFor(
  { majorIgnored }: PackageInfo,
  { heldFix, ignoredFix, notOfferedFix, fixedByLatest, fixUnknown }: HeadlessVulnerability
): NoUpdateReason {
  if (heldFix) return 'heldByCooldown'
  if (majorIgnored && fixedByLatest) return 'ignoreMajor'
  if (ignoredFix) return 'ignoreMajorAndCooldown'
  if (notOfferedFix) return 'notOffered'
  return fixUnknown ? 'notChecked' : 'noFix'
}

/**
 * Build the machine-readable `--json` payload from the scanned + outdated package sets.
 * `vulnerabilities` is null when the audit was skipped (--no-audit).
 */
export function buildHeadlessReport(
  all: PackageInfo[],
  outdated: PackageInfo[],
  vulnerabilities: VulnerabilityMap | null,
  {
    cooldown,
    auditFailures = [],
    unreadable = [],
    unreadableFolders = [],
    skipped = [],
    ignored = [],
    changelogs,
    notInstalled,
    known,
    installed,
  }: HeadlessRunFindings = {}
): HeadlessReport {
  const failedKeys = new Set(
    auditFailures.flatMap(({ packages }) => packages.map((pkg) => auditKey(pkg.name, pkg.version)))
  )
  const isUnaudited = (pkg: PackageInfo) => failedKeys.has(auditKey(pkg.name, pkg.currentVersion))
  const unaudited = all.filter(isUnaudited)
  const unknown = vulnerabilities === null || (all.length > 0 && unaudited.length === all.length)
  const place = (pkg: PackageInfo) => ({
    name: pkg.name,
    current: pkg.currentVersion,
    type: pkg.type,
    packageJsonPath: pkg.packageJsonPath,
  })
  const auditResult = (
    pkg: PackageInfo
  ): Pick<HeadlessReportEntry, 'vulnerability' | 'auditFailed'> => {
    const vulnerability = vulnerabilities?.get(pkg)
    return {
      ...(vulnerability ? { vulnerability } : {}),
      ...(isUnaudited(pkg) ? { auditFailed: true } : {}),
    }
  }
  /** What is known of the versions around the declared one, for a package that was looked into. */
  const versions = (
    pkg: PackageInfo
  ): Pick<HeadlessReportEntry, 'installed' | 'advisoriesByVersion'> => {
    if (!installed?.has(pkg)) return {}
    const version = installed.get(pkg)
    const byVersion: Record<string, VersionAdvisory[]> = {}
    for (const one of reportedVersions(pkg, version, vulnerabilities?.get(pkg))) {
      const advisories = known?.of(pkg.name, one)
      if (advisories) byVersion[one] = advisories.map(describeAdvisory)
    }
    return {
      ...(version ? { installed: version } : {}),
      ...(vulnerabilities === null || isUnaudited(pkg) ? {} : { advisoriesByVersion: byVersion }),
    }
  }
  // Drawn from `all`, not `outdated`: a package whose only newer versions are inside the
  // cooldown window is not outdated, and is precisely the case that must stay visible.
  // One entry per location, matching `outdated` — the same package held in five workspaces
  // is five rows, because each names a different file.
  const held: HeadlessCooldownHold[] = packagesWithHolds(all).map((pkg) => ({
    ...place(pkg),
    ...pkg.heldByCooldown,
    ...auditResult(pkg),
  }))
  // Also from `all`: a failed lookup is not outdated either, and must not pass for up to date.
  const failed: HeadlessFailedLookup[] = all
    .filter((pkg) => pkg.lookupFailed)
    .map((pkg) => ({ ...place(pkg), ...(pkg.catalog ? { catalog: pkg.catalog } : {}) }))
  const notOffered = all.flatMap((pkg) =>
    (pkg.notOffered ?? []).map(
      (one): HeadlessNotOffered => ({
        ...place(pkg),
        ...(pkg.catalog ? { catalog: pkg.catalog } : {}),
        ...one,
      })
    )
  )

  return {
    schemaVersion: HEADLESS_SCHEMA_VERSION,
    summary: {
      total: all.length,
      outdated: outdated.length,
      major: outdated.filter((pkg) => pkg.hasMajorUpdate).length,
      // null when nothing was checked: 0 would read as "no known advisories".
      vulnerable: unknown ? null : vulnerabilities.size,
      heldFixes: unknown
        ? null
        : new Set(
            cooldownNotices(vulnerabilities)
              .filter((notice) => notice.heldFix)
              .map((notice) => notice.name)
          ).size,
      // Unique names, like `failed`: packages whose advisory request failed.
      auditFailed: new Set(unaudited.map((pkg) => pkg.name)).size,
      // Unique packages, NOT array length: this is a risk count, and one package
      // held across five workspaces is one thing to think about, not five.
      heldByCooldown: countHeldPackages(all),
      // Unique names too: the lookup is per package, so one failure is one, however many
      // workspaces declare it.
      failed: failedLookupNames(all).length,
      unreadable: unreadable.length,
      unreadableFolders: unreadableFolders.length,
      skipped: skipped.length,
      applied: outdated.filter((pkg) => pkg.applied !== undefined).length,
    },
    outdated: outdated.map((pkg) => {
      const entry: HeadlessReportEntry = {
        name: pkg.name,
        current: pkg.currentVersion,
        range: pkg.rangeVersion,
        latest: pkg.latestVersion,
        type: pkg.type,
        packageJsonPath: pkg.packageJsonPath,
        hasMajorUpdate: pkg.hasMajorUpdate,
      }
      if (pkg.majorIgnored) entry.majorIgnored = true
      if (pkg.catalog) entry.catalog = pkg.catalog
      if (pkg.deprecated) entry.deprecated = pkg.deprecated
      if (pkg.enginesNode) entry.enginesNode = pkg.enginesNode
      if (pkg.heldByCooldown) entry.heldByCooldown = pkg.heldByCooldown
      if (pkg.notOffered) entry.notOffered = pkg.notOffered
      if (pkg.heldByPatch) entry.heldByPatch = pkg.heldByPatch
      if (pkg.applied !== undefined) entry.applied = pkg.applied
      if (pkg.revertedByVerify) entry.revertedByVerify = pkg.revertedByVerify
      if (pkg.installFailed) entry.installFailed = true
      return { ...entry, ...versions(pkg), ...auditResult(pkg) }
    }),
    heldByCooldown: held,
    notOffered,
    vulnerableWithoutUpdate: withoutUpdate(all, vulnerabilities ?? new Map()).map(
      ({ pkg, vulnerability, reason }) => ({
        ...place(pkg),
        ...(pkg.catalog ? { catalog: pkg.catalog } : {}),
        latest: pkg.latestVersion,
        reason,
        ...versions(pkg),
        ...(pkg.heldByCooldown ? { heldByCooldown: pkg.heldByCooldown } : {}),
        ...(pkg.notOffered ? { notOffered: pkg.notOffered } : {}),
        ...(pkg.installedInCooldown ? { installedInCooldown: ageOf(pkg.installedInCooldown) } : {}),
        vulnerability,
      })
    ),
    failed,
    unaudited: auditFailures.map(({ registry, packages, message }) => ({
      registry,
      reason: message,
      packages: [...new Set(packages.map(({ name }) => name))].sort(comparePackageNames),
    })),
    unreadable,
    unreadableFolders,
    skipped,
    ignored,
    ...(notInstalled ? { notInstalled } : {}),
    ...(cooldown ? { cooldown } : {}),
    ...(changelogs ? { changelogs } : {}),
  }
}

/** Without the version, which `current` has already. */
function ageOf({ publishedAt, ageMinutes, eligibleInMinutes }: HeldVersion) {
  return { publishedAt, ageMinutes, eligibleInMinutes }
}

/** The versions an entry names besides the declared one. */
function reportedVersions(
  pkg: PackageInfo,
  installed: string | undefined,
  vulnerability: HeadlessVulnerability | undefined
): string[] {
  const { hasRangeUpdate, rangeVersion, latestVersion, applied } = pkg
  const range = hasRangeUpdate ? rangeVersion : undefined
  // The one that is written is a range: it stands for its lowest version, like the declared one.
  const written = applied === undefined ? undefined : toComparableVersion(applied)
  const { heldFix, ignoredFix, notOfferedFix } = vulnerability ?? {}
  // Of a vulnerable package also the newest that nothing offers, so that nobody takes it for one
  // without a newer version.
  const newest = vulnerability
    ? [pkg.heldMajors?.at(-1), ...checkable(pkg.notOffered), pkg.newerVersions?.().at(-1)]
    : []
  const others = [heldFix, ignoredFix, notOfferedFix, ...newest].map((one) => one?.version)
  return [installed, range, latestVersion, written, ...others].filter(
    (version) => typeof version === 'string'
  )
}

/** Render the plain, line-based report (one line per package + a recap) as a single string. */
export function renderPlainReport(
  outdated: PackageInfo[],
  vulnerabilities: VulnerabilityMap,
  all: PackageInfo[] = outdated,
  findings: HeadlessRunFindings = {}
): string {
  const { cooldown, auditFailures = [], ignored = [] } = findings
  const failed = failedLookupNames(all).length
  const notices = cooldown
    ? describeCooldownNotices(cooldownNotices(vulnerabilities), cooldown)
    : []
  const blocks: string[][] = []
  const hasNotice = (pkg: PackageInfo) => {
    const vulnerability = vulnerabilities.get(pkg)
    return vulnerability !== undefined && cooldownNotice(pkg, vulnerability).length > 0
  }
  // Those with a notice are named there, and a held version that is no fix has a marker.
  const open = withoutUpdate(all, vulnerabilities).filter(({ pkg }) => !hasNotice(pkg))
  const unfixed = open.filter(({ pkg }) => !pkg.heldByCooldown)
  const notOffered = notOfferedLines(all)

  if (outdated.length === 0) {
    // "Up to date" would be a lie while there is a vulnerability to do something about or a newer
    // version that is not on offer, and cannot be known at all for what was not checked.
    const unchecked = uncheckedSummary({ ...findings, failed })
    if (unchecked) blocks.push([`${unchecked}.`])
    else if (open.length > 0 || notOffered.length > 0) blocks.push(['No updates found.'])
    else if (notices.length === 0) {
      blocks.push(['All dependencies are up to date — no upgrades needed.'])
    }
  } else {
    blocks.push(
      outdated.map((pkg) => {
        const beyond = isBreakingUpgrade(pkg.currentVersion, pkg.latestVersion)
          ? ' (major)'
          : ' (outside its range)'
        const major = pkg.hasMajorUpdate ? beyond : ''
        const deprecated = pkg.deprecated ? '  [deprecated]' : ''
        // With ignoreMajor in effect the actionable target is the in-range bump,
        // so the arrow points there instead of at the suppressed major.
        const displayTarget = pkg.majorIgnored ? pkg.rangeVersion : pkg.latestVersion
        return `${pkg.name}  ${pkg.currentVersion} → ${displayTarget}  [${pkg.type}]${major}${vulnMarker(pkg, vulnerabilities.get(pkg), findings)}${deprecated}`
      })
    )
    const fileCount = new Set(outdated.map((pkg) => pkg.packageJsonPath)).size
    const vulnerable = outdated.filter((pkg) => vulnerabilities.has(pkg)).length
    const vulnNote = vulnerable > 0 ? ` — ${vulnerable} with known vulnerabilities` : ''
    blocks.push([`${outdated.length} package(s) outdated across ${fileCount} file(s)${vulnNote}.`])
  }

  const shown = new Set(outdated)
  const held = packagesWithHolds(all)
    .filter((pkg) => !hasNotice(pkg))
    .map(
      (pkg): HeldEntry => ({
        name: pkg.name,
        hold: pkg.heldByCooldown,
        // An outdated package has its marker above.
        ...(shown.has(pkg) ? {} : unfixedBy(pkg, vulnerabilities.get(pkg))),
      })
    )
  if (notices.length > 0) blocks.push(notices)
  if (unfixed.length > 0) blocks.push(unfixedLines(unfixed))
  if (held.length > 0) blocks.push(heldLines(held))
  if (notOffered.length > 0) blocks.push(notOffered)
  const unaudited = new Set(auditFailures.flatMap(({ packages }) => packages.map((p) => p.name)))
  if (unaudited.size > 0) {
    blocks.push([`${unaudited.size} package(s) were not checked for known vulnerabilities.`])
  }
  if (ignored.length > 0) {
    blocks.push([
      `${ignored.length} package(s) were not checked, because the config ignores them: ${upToFive(ignored)}.`,
    ])
  }
  return blocks.map((lines) => lines.join('\n')).join('\n\n')
}

/** What keeps each outdated package as it is, for an --apply that had nothing to write. */
export function renderNothingUpgraded(outdated: PackageInfo[], target: ApplyTarget): string {
  const reasons = new Map<string, Set<string>>()
  for (const { name, type, heldByPatch } of outdated) {
    const byPatch = heldByPatch
      ? 'tied to its version by a pnpm patch'
      : `outside --target ${target}`
    const reason =
      type === 'peerDependencies' ? 'a peer range, which --apply never writes' : byPatch
    reasons.set(reason, (reasons.get(reason) ?? new Set()).add(name))
  }
  const lines = Array.from(reasons, ([reason, names]) => `  ${reason}: ${upToFive([...names])}`)
  return ['Nothing was upgraded:', ...lines].join('\n')
}

interface HeldEntry {
  name: string
  hold: CooldownHold
  unfixed?: HeadlessVulnerability // A known vulnerability that the hold doesn't fix
  verdict?: string // What it says of that
}

function unfixedBy(
  pkg: Held<PackageInfo>,
  vulnerability: HeadlessVulnerability | undefined
): Pick<HeldEntry, 'unfixed' | 'verdict'> {
  if (!vulnerability) return {}
  const { version } = pkg.heldByCooldown
  const verdict = vulnerability.fixUnknown
    ? `not checked whether ${version} fixes it`
    : `not fixed by ${version}`
  return { unfixed: vulnerability, verdict: fixOutOfReach(pkg, vulnerability) ?? verdict }
}

/**
 * The cooldown recap: what was withheld, so a held version is never silently missing. Packages with
 * a notice are not in it: the notice names the version.
 *
 * Collapsed to one line per (package, held version). A workspace repo carries one entry per
 * location, and the hold is a property of the published package, not of where it is depended
 * on — printing it once per workspace would be pure repetition.
 */
function heldLines(held: HeldEntry[]): string[] {
  const unique = new Map<string, HeldEntry>()
  for (const entry of held) {
    const key = `${entry.name}@${entry.hold.version}`
    if (!unique.has(key) || entry.unfixed) unique.set(key, entry)
  }

  const lines = [`Held by release-age cooldown (${unique.size}):`]
  for (const { name, hold, unfixed, verdict } of unique.values()) {
    const extra = hold.count > 1 ? ` (+${hold.count - 1} more)` : ''
    const clears = hold.eligibleInMinutes > 0 ? `, ${formatAge(hold.eligibleInMinutes)} left` : ''
    const vuln = unfixed ? `  [vuln: ${unfixed.count} ${unfixed.highestSeverity} → ${verdict}]` : ''
    lines.push(
      `  ${name}  ${hold.version}  published ${formatAge(hold.ageMinutes)} ago${clears}${extra}${vuln}`
    )
  }
  return lines
}

/**
 * What a run that prints no report has to say about the fixes that inup doesn't offer, or somebody
 * who has just upgraded everything would not know that there is more to do.
 */
export function unofferedFixLines(vulnerabilities: VulnerabilityMap): string[] {
  const open = [...vulnerabilities].flatMap(([pkg, vulnerability]) =>
    vulnerability.notOfferedFix && cooldownNotice(pkg, vulnerability).length === 0
      ? { pkg, vulnerability, reason: reasonFor(pkg, vulnerability) }
      : []
  )
  return open.length > 0 ? unfixedLines(open) : []
}

/** One line per package and range, however many files declare it. */
function unfixedLines(unfixed: ReturnType<typeof withoutUpdate>): string[] {
  const lines = new Set(
    unfixed.map(({ pkg, vulnerability, reason }) => {
      const { count, highestSeverity } = vulnerability
      const newer = [...(pkg.heldMajors ?? []), ...(pkg.newerVersions?.() ?? [])]
      // Nobody can say it of the prereleases, so they are the exception.
      const none = pkg.notOffered ? 'no newer version on offer' : 'no newer version'
      const noFix = newer.length > 0 ? 'not fixed by any newer version' : none
      const why =
        fixOutOfReach(pkg, vulnerability) ??
        (reason === 'notChecked'
          ? 'not checked whether an upgrade fixes it'
          : pkg.majorIgnored
            ? `not fixed by ${pkg.latestVersion}`
            : noFix)
      return `  ${pkg.name}  ${pkg.applied ?? pkg.currentVersion}  [vuln: ${count} ${highestSeverity} → ${why}]`
    })
  )
  const names = new Set(unfixed.map(({ pkg }) => pkg.name)).size
  return [
    `${names} package(s) have a known vulnerability that no upgrade on offer fixes:`,
    ...lines,
  ]
}

/** A compact `[vuln: N sev → verdict]` tag for the plain report; '' when there are none. */
function vulnMarker(
  pkg: PackageInfo,
  vulnerability: HeadlessVulnerability | undefined,
  { known, installed }: HeadlessRunFindings
): string {
  if (!vulnerability) return ''
  const { count, highestSeverity, fixedByRange, fixedByLatest, fixUnknown, heldFix } = vulnerability
  const { name, currentVersion } = pkg
  const nearer = unofferedFixInRange(
    currentVersion,
    pkg.notOffered,
    (version) =>
      known?.of(name, version)?.length === 0 &&
      isUpgrade(currentVersion, version, installed?.get(pkg))
  )
  const too = nearer ? `, and by ${nearer.version}, which is ${describeNotOffered(nearer)}` : ''
  // Prefer the cheaper fix: if the in-range bump already clears it, that's the safer action.
  const verdict = fixedByRange
    ? 'fixed by range upgrade'
    : fixedByLatest
      ? `fixed by latest${too}`
      : (fixOutOfReach(pkg, vulnerability) ??
        (fixUnknown ? 'not checked whether an upgrade fixes it' : 'not fixed by upgrade'))
  let held = ''
  if (heldFix) {
    const does = describeFix(heldFix, count)
    const fix = does === 'fixes it' ? `fix ${heldFix.version}` : `${heldFix.version} ${does},`
    held = `, ${fix} held by the cooldown`
  }
  return `  [vuln: ${count} ${highestSeverity} → ${verdict}${held}]`
}

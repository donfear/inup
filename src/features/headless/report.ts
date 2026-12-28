import { countHeldPackages, packagesWithHolds } from '../../shared/cooldown'
import { formatAge } from '../../shared/duration'
import type { CooldownHold, PackageInfo } from '../../shared/types'
import { isBreakingUpgrade } from '../../shared/versions'
import { describeHeldFixes, type HeadlessVulnerability, type HeldFixNotice } from '../audit'
import type { ReleaseHistory } from '../changelog'
import type { UnreadableManifest } from '../upgrade'
import {
  HEADLESS_SCHEMA_VERSION,
  type HeadlessCooldownHold,
  type HeadlessCooldownStatus,
  type HeadlessFailedLookup,
  type HeadlessReport,
  type HeadlessReportEntry,
} from './types'

type VulnerabilityMap = Map<PackageInfo, HeadlessVulnerability>

/** Unique names of the packages whose registry lookup failed, in scan order. */
export function failedLookupNames(all: PackageInfo[]): string[] {
  return [...new Set(all.filter((pkg) => pkg.lookupFailed).map((pkg) => pkg.name))]
}

/** What a run found out besides the packages themselves. */
export interface HeadlessRunFindings {
  cooldown?: HeadlessCooldownStatus | null
  /**
   * The outdated packages whose advisory request failed: they carry `auditFailed`, and when it is
   * every outdated package the vulnerable count is null, because nothing it counts was checked.
   */
  unaudited?: ReadonlySet<PackageInfo>
  unreadable?: UnreadableManifest[]
  changelogs?: ReleaseHistory[]
  /** The version found in node_modules for each package, where there is one. */
  installed?: ReadonlyMap<PackageInfo, string | undefined>
}

/**
 * What the audit covers: the outdated packages, and those with nothing on offer only because the
 * cooldown holds it back. Those are where a vulnerability with a fix would pass for up to date.
 */
export function packagesToAudit(all: PackageInfo[], outdated: PackageInfo[]): PackageInfo[] {
  const shown = new Set(outdated)
  return [...outdated, ...packagesWithHolds(all).filter((pkg) => !shown.has(pkg))]
}

/** The vulnerable packages whose fix the cooldown holds back. */
export function heldFixNotices(vulnerabilities: VulnerabilityMap): HeldFixNotice[] {
  const notices: HeldFixNotice[] = []
  for (const [{ name, currentVersion }, { count, highestSeverity, heldFix }] of vulnerabilities) {
    if (heldFix) notices.push({ name, current: currentVersion, count, highestSeverity, heldFix })
  }
  return notices
}

/**
 * Build the machine-readable `--json` payload from the scanned + outdated package sets.
 * `vulnerabilities` is null when the audit was skipped (--no-audit). `unaudited` holds the
 * packages to audit whose advisory request failed: they carry `auditFailed`, and when it is every
 * one of them the vulnerable count is null — nothing it counts was checked.
 */
export function buildHeadlessReport(
  all: PackageInfo[],
  outdated: PackageInfo[],
  vulnerabilities: VulnerabilityMap | null,
  {
    cooldown,
    unaudited = new Set(),
    unreadable = [],
    changelogs,
    installed,
  }: HeadlessRunFindings = {}
): HeadlessReport {
  const toAudit = packagesToAudit(all, outdated)
  const nothingAudited = toAudit.length > 0 && toAudit.every((pkg) => unaudited.has(pkg))
  const unknown = vulnerabilities === null || nothingAudited
  const auditResult = (
    pkg: PackageInfo
  ): Pick<HeadlessReportEntry, 'vulnerability' | 'auditFailed'> => {
    const vulnerability = vulnerabilities?.get(pkg)
    return {
      ...(vulnerability ? { vulnerability } : {}),
      ...(unaudited.has(pkg) ? { auditFailed: true } : {}),
    }
  }
  // Drawn from `all`, not `outdated`: a package whose only newer versions are inside the
  // cooldown window is not outdated, and is precisely the case that must stay visible.
  // One entry per location, matching `outdated` — the same package held in five workspaces
  // is five rows, because each names a different file.
  const held: HeadlessCooldownHold[] = packagesWithHolds(all).map((pkg) => ({
    name: pkg.name,
    current: pkg.currentVersion,
    type: pkg.type,
    packageJsonPath: pkg.packageJsonPath,
    ...pkg.heldByCooldown,
    ...auditResult(pkg),
  }))
  // Also from `all`: a failed lookup is not outdated either, and must not pass for up to date.
  const failed: HeadlessFailedLookup[] = all
    .filter((pkg) => pkg.lookupFailed)
    .map((pkg) => ({
      name: pkg.name,
      current: pkg.currentVersion,
      type: pkg.type,
      packageJsonPath: pkg.packageJsonPath,
      ...(pkg.catalog ? { catalog: pkg.catalog } : {}),
    }))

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
        : new Set(heldFixNotices(vulnerabilities).map((notice) => notice.name)).size,
      // Unique names, like `failed`: packages whose advisory request failed.
      auditFailed: new Set([...unaudited].map((pkg) => pkg.name)).size,
      // Unique packages, NOT array length: this is a risk count, and one package
      // held across five workspaces is one thing to think about, not five.
      heldByCooldown: countHeldPackages(all),
      // Unique names too: the lookup is per package, so one failure is one, however many
      // workspaces declare it.
      failed: failedLookupNames(all).length,
      unreadable: unreadable.length,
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
      const installedVersion = installed?.get(pkg)
      if (installedVersion) entry.installed = installedVersion
      if (pkg.majorIgnored) entry.majorIgnored = true
      if (pkg.catalog) entry.catalog = pkg.catalog
      if (pkg.deprecated) entry.deprecated = pkg.deprecated
      if (pkg.enginesNode) entry.enginesNode = pkg.enginesNode
      if (pkg.heldByCooldown) entry.heldByCooldown = pkg.heldByCooldown
      if (pkg.heldByPatch) entry.heldByPatch = pkg.heldByPatch
      if (pkg.applied !== undefined) entry.applied = pkg.applied
      if (pkg.revertedByVerify) entry.revertedByVerify = pkg.revertedByVerify
      if (pkg.installFailed) entry.installFailed = true
      return { ...entry, ...auditResult(pkg) }
    }),
    heldByCooldown: held,
    failed,
    unreadable,
    ...(cooldown ? { cooldown } : {}),
    ...(changelogs ? { changelogs } : {}),
  }
}

/** Render the plain, line-based report (one line per package + a recap) as a single string. */
export function renderPlainReport(
  outdated: PackageInfo[],
  vulnerabilities: VulnerabilityMap,
  all: PackageInfo[] = outdated,
  cooldown?: HeadlessCooldownStatus | null
): string {
  const failed = failedLookupNames(all).length
  const heldFixes = cooldown ? describeHeldFixes(heldFixNotices(vulnerabilities), cooldown) : []
  const blocks: string[][] = []

  if (outdated.length === 0) {
    // "Up to date" would be a lie while the cooldown is holding a fix back, and cannot be known at
    // all for a package whose registry lookup failed.
    if (failed > 0)
      blocks.push([`No updates found, but ${failed} package(s) could not be checked.`])
    else if (heldFixes.length === 0) {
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
        return `${pkg.name}  ${pkg.currentVersion} → ${displayTarget}  [${pkg.type}]${major}${vulnMarker(vulnerabilities.get(pkg))}${deprecated}`
      })
    )
    const fileCount = new Set(outdated.map((pkg) => pkg.packageJsonPath)).size
    const vulnerable = outdated.filter((pkg) => vulnerabilities.has(pkg)).length
    const vulnNote = vulnerable > 0 ? ` — ${vulnerable} with known vulnerabilities` : ''
    blocks.push([`${outdated.length} package(s) outdated across ${fileCount} file(s)${vulnNote}.`])
  }

  const shown = new Set(outdated)
  const held = packagesWithHolds(all).map((pkg): HeldEntry => {
    const vulnerability = vulnerabilities.get(pkg)
    // An outdated package has its marker above, and a fix that waits is in the block about it.
    const elsewhere = shown.has(pkg) || vulnerability?.heldFix
    return {
      name: pkg.name,
      hold: pkg.heldByCooldown,
      unfixed: elsewhere ? undefined : vulnerability,
    }
  })
  if (heldFixes.length > 0) blocks.push(heldFixes)
  if (held.length > 0) blocks.push(heldLines(held))
  return blocks.map((lines) => lines.join('\n')).join('\n\n')
}

interface HeldEntry {
  name: string
  hold: CooldownHold
  unfixed?: HeadlessVulnerability // A known vulnerability no version fixes, held or not
}

/**
 * The cooldown recap: what was withheld, so a held version is never silently missing.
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
  for (const { name, hold, unfixed } of unique.values()) {
    const extra = hold.count > 1 ? ` (+${hold.count - 1} more)` : ''
    const clears = hold.eligibleInMinutes > 0 ? `, ${formatAge(hold.eligibleInMinutes)} left` : ''
    const vuln = unfixed
      ? `  [vuln: ${unfixed.count} ${unfixed.highestSeverity} → not fixed by ${hold.version}]`
      : ''
    lines.push(
      `  ${name}  ${hold.version}  published ${formatAge(hold.ageMinutes)} ago${clears}${extra}${vuln}`
    )
  }
  return lines
}

/** A compact `[vuln: N sev → verdict]` tag for the plain report; '' when there are none. */
function vulnMarker(vulnerability: HeadlessVulnerability | undefined): string {
  if (!vulnerability) return ''
  const { count, highestSeverity, fixedByRange, fixedByLatest, heldFix } = vulnerability
  // Prefer the cheaper fix: if the in-range bump already clears it, that's the safer action.
  const verdict = fixedByRange
    ? 'fixed by range upgrade'
    : fixedByLatest
      ? 'fixed by latest only'
      : 'not fixed by upgrade'
  const held = heldFix ? `, fix ${heldFix.version} held by the cooldown` : ''
  return `  [vuln: ${count} ${highestSeverity} → ${verdict}${held}]`
}

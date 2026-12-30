import type { NotInstalledReason } from '../../shared/install-places'
import type { CooldownHold, DependencyType, HeldVersion, NotOffered } from '../../shared/types'
import type { HeadlessVulnerability, VersionAdvisory } from '../audit'
import type { ReleaseHistory } from '../changelog'
import type { SkippedDependency, UnreadableFolder, UnreadableManifest } from '../upgrade'

/** Version policy for `--apply`: how far to bump. `minor`/`patch` stay in-range; `latest` allows majors. */
export type ApplyTarget = 'minor' | 'patch' | 'latest'

export interface HeadlessOptions {
  json?: boolean // Emit a machine-readable JSON report on stdout
  agent?: boolean // Emit a short Markdown report for AI agents on stdout, with the commands to run next
  check?: boolean // Exit non-zero when updates exist (CI gate)
  apply?: boolean // Write the bumps to package.json + run install (the only write path)
  changelog?: boolean // Add the release notes of every version the upgrades pass through
  target?: ApplyTarget // --apply version policy; defaults to 'minor' (in-range only)
}

/** Bump when the `--json` shape changes in a way consumers (scripts, agents) must adapt to. */
export const HEADLESS_SCHEMA_VERSION = 2

/**
 * A package the release-age cooldown withheld a version from.
 *
 * Reported at the top level rather than only inside `outdated`, because a package whose ONLY
 * newer versions are inside the cooldown window is not outdated — it would otherwise be
 * indistinguishable from a package that is genuinely up to date. Superset: packages that are
 * also outdated appear here AND carry `heldByCooldown` on their `outdated` entry.
 */
export interface HeadlessCooldownHold extends CooldownHold {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  type: DependencyType
  packageJsonPath: string
  vulnerability?: HeadlessVulnerability // As in `outdated`: a held package is audited too
  auditFailed?: true // As in `outdated`
}

/**
 * A version that would be on offer, and why it is not. At the top level for the same reason as
 * `heldByCooldown`: most of these packages are not outdated, and would look like there is nothing.
 */
export interface HeadlessNotOffered extends NotOffered {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  type: DependencyType
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
}

/**
 * What keeps a vulnerable package without an update from a fix: there is none, the config's
 * ignoreMajor, the release-age cooldown (see `vulnerability.heldFix`), both at once (see
 * `vulnerability.ignoredFix`), inup doesn't offer the version (see `vulnerability.notOfferedFix`), or
 * nobody knows, because the registry could not be asked.
 */
export type NoUpdateReason =
  | 'noFix'
  | 'ignoreMajor'
  | 'heldByCooldown'
  | 'ignoreMajorAndCooldown'
  | 'notOffered'
  | 'notChecked'

/** A vulnerable package that is not in `outdated`, because there is nothing to upgrade to. */
export interface HeadlessVulnerableWithoutUpdate {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  type: DependencyType
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
  latest: string // As in `outdated`; with reason 'ignoreMajor' the version that has the fix
  reason: NoUpdateReason
  installed?: string // As in `outdated`
  advisoriesByVersion?: Record<string, VersionAdvisory[]> // As in `outdated`
  heldByCooldown?: CooldownHold // As in `outdated`
  notOffered?: NotOffered[] // As in `outdated`
  /**
   * The declared version, the lowest that `current` allows, is itself inside the cooldown. It may be
   * a bad release that an older version is safe from.
   */
  installedInCooldown?: Omit<HeldVersion, 'version'>
  vulnerability: HeadlessVulnerability
}

/** A registry that did not answer the request for advisories: its packages were not audited. */
export interface HeadlessAuditFailure {
  registry: string | null // Origin, or words for a setting with a variable; null without a usable one
  reason: string
  packages: string[] // Unique names
}

/**
 * A dependency whose registry lookup failed (network, auth, or not found), so nothing is known
 * about its updates. Listed so a failure is never read as "up to date" — both are absent from
 * `outdated`.
 */
export interface HeadlessFailedLookup {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  type: DependencyType
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
}

/** A file that inup writes versions in, but runs no install for. */
export interface HeadlessNotInstalled {
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  /**
   * 'neverInstalled': no workspace lists the project, and it has neither a lockfile nor a
   * node_modules folder, like a template. 'membershipUnknown': the same, but the lockfile of the
   * workspace doesn't name its projects, so it may be one of them. 'refusedByYarn': Yarn 2 and newer install a project below
   * another one only when a workspace lists it or it has a yarn.lock.
   */
  reason: NotInstalledReason
}

export interface HeadlessReportEntry {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  range: string // Latest version the current range allows; for an exact version, the latest ^ would allow
  latest: string // Absolute latest version
  type: DependencyType
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
  hasMajorUpdate: boolean
  installed?: string // Version installed for this manifest when the run ended, from node_modules or, with Yarn PnP, yarn.lock. Looked up for vulnerable packages only (absent there: not installed, not the same for every user of a catalog entry, or it can't be told)
  /**
   * The known advisories of `installed`, `range`, `latest` and the fixes that are not on offer, by
   * version number: none when the list is empty, and nobody was asked when a version is missing. For
   * vulnerable packages only, unless the report is for an agent.
   */
  advisoriesByVersion?: Record<string, VersionAdvisory[]>
  majorIgnored?: boolean // Major update exists but the config file ignoreMajor suppresses it (hasMajorUpdate is false)
  deprecated?: string // npm deprecation message for the latest version, if any
  enginesNode?: string // declared engines.node range for the latest version, if any
  vulnerability?: HeadlessVulnerability // Advisories on the current or the installed version + whether upgrading clears them
  auditFailed?: true // The advisory request for this package failed: no vulnerability does NOT mean none known
  heldByCooldown?: CooldownHold // A newer version exists but minimumReleaseAge withheld it
  notOffered?: NotOffered[] // Newer versions that are not on offer for another reason
  heldByPatch?: string // --apply skipped it: this pnpm patch key is pinned to a version the bump would leave
  applied?: string // --apply wrote this specifier (absent: left as it was)
  revertedByVerify?: string // --apply put it back: its upgrade fails this verify command
  installFailed?: true // With revertedByVerify: it was the install that failed, so the command never ran
}

export interface HeadlessReport {
  schemaVersion: number // HEADLESS_SCHEMA_VERSION — lets agents pin to a known shape
  summary: {
    total: number // Packages scanned
    outdated: number // Packages with an available update
    major: number // Of the outdated, how many have a latest beyond the in-range target
    vulnerable: number | null // Of the scanned, how many have ≥1 known advisory, with an update or without; null with --no-audit or when none could be audited
    heldFixes: number | null // Packages with a known advisory whose fix the cooldown holds back (unique names); null when `vulnerable` is
    auditFailed: number // Packages that could not be audited because their registry's advisory request failed (unique names)
    heldByCooldown: number // Packages with ≥1 version withheld by minimumReleaseAge (0 when disabled)
    failed: number // Packages whose registry lookup failed (unique names)
    unreadable: number // Files that could not be read, package.json or the catalogs' pnpm-workspace.yaml: nothing they declare was checked
    unreadableFolders: number // Folders that could not be opened: packages in them were not found
    skipped: number // Declarations that were not checked because of what they say: a range, or a catalog reference without an entry
    applied: number // Of the outdated, how many --apply wrote (0 without --apply)
  }
  outdated: HeadlessReportEntry[]
  heldByCooldown: HeadlessCooldownHold[] // Every withheld package, outdated or not
  notOffered: HeadlessNotOffered[] // Every version that is not on offer for another reason, outdated package or not
  vulnerableWithoutUpdate: HeadlessVulnerableWithoutUpdate[] // One entry per location, like `outdated`
  failed: HeadlessFailedLookup[] // One entry per location, like `outdated`
  unaudited: HeadlessAuditFailure[] // One entry per registry that failed
  unreadable: UnreadableManifest[] // One entry per file, with the reason
  unreadableFolders: UnreadableFolder[] // One entry per folder, with the reason
  skipped: SkippedDependency[] // One entry per location, like `outdated`
  ignored: string[] // Declared packages the ignore list left out: nothing about them was looked up
  notInstalled?: HeadlessNotInstalled[] // Present only with --apply: the files it wrote without an install. For an agent always, with those it would write
  cooldown?: HeadlessCooldownStatus // Present only when a release-age cooldown was configured
  changelogs?: ReleaseHistory[] // Present only with --changelog: one entry per outdated package
}

/**
 * Whether the configured cooldown could actually act.
 *
 * The policy fails open on missing publish times, so a registry that doesn't expose `time`
 * yields an empty `heldByCooldown` — byte-identical to "every version is old enough". Without
 * this, a consumer cannot tell a satisfied cooldown from an inert one, and would read a
 * disabled control as a passing check.
 */
export interface HeadlessCooldownStatus {
  minimumReleaseAge: number // The configured window, in minutes
  source: string // Where it was set: "--minimum-release-age", "the inup config file", or the package manager's file
  publishTimesAvailable: boolean // false = the registry returned no `time`; the cooldown did nothing
}

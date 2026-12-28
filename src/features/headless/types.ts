import type { CooldownHold, DependencyType } from '../../shared/types'
import type { HeadlessVulnerability } from '../audit'
import type { ReleaseHistory } from '../changelog'
import type { UnreadableManifest } from '../upgrade'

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

export interface HeadlessReportEntry {
  name: string
  current: string // Raw specifier from package.json (with ^/~ prefix)
  range: string // Latest version the current range allows; for an exact version, the latest ^ would allow
  latest: string // Absolute latest version
  type: DependencyType
  packageJsonPath: string // pnpm-workspace.yaml for catalog entries
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
  hasMajorUpdate: boolean
  installed?: string // Version in node_modules for this manifest when the run ended (absent: not installed, not the same for every user of a catalog entry, or Yarn PnP)
  majorIgnored?: boolean // Major update exists but the config file ignoreMajor suppresses it (hasMajorUpdate is false)
  deprecated?: string // npm deprecation message for the latest version, if any
  enginesNode?: string // declared engines.node range for the latest version, if any
  vulnerability?: HeadlessVulnerability // Advisories on the current version + whether upgrading clears them
  auditFailed?: true // The advisory request for this package failed: no vulnerability does NOT mean none known
  heldByCooldown?: CooldownHold // A newer version exists but minimumReleaseAge withheld it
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
    vulnerable: number | null // Of the outdated and the held, how many have ≥1 known advisory on the current version; null with --no-audit or when none of them could be audited
    heldFixes: number | null // Packages with a known advisory whose fix the cooldown holds back (unique names); null when `vulnerable` is
    auditFailed: number // Of the outdated and the held, how many could not be audited because their registry's advisory request failed (unique names)
    heldByCooldown: number // Packages with ≥1 version withheld by minimumReleaseAge (0 when disabled)
    failed: number // Packages whose registry lookup failed (unique names)
    unreadable: number // package.json files that could not be read: nothing they declare was checked
    applied: number // Of the outdated, how many --apply wrote (0 without --apply)
  }
  outdated: HeadlessReportEntry[]
  heldByCooldown: HeadlessCooldownHold[] // Every withheld package, outdated or not
  failed: HeadlessFailedLookup[] // One entry per location, like `outdated`
  unreadable: UnreadableManifest[] // One entry per file, with the reason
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

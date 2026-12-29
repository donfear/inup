import type { ChalkInstance } from 'chalk'

export type VulnerabilitySeverity = 'info' | 'low' | 'moderate' | 'high' | 'critical'

export interface VulnerabilitySummary {
  count: number
  highestSeverity: VulnerabilitySeverity
  detailsUrl?: string
  advisories: Array<{
    id: number
    title: string
    severity: VulnerabilitySeverity
    url: string
  }>
  heldFix?: HeldFix // The release-age cooldown holds back a version that fixes it
  heldFixUnknown?: 'checking' | 'failed' // Whether one of the versions it holds back does isn't known, not yet or at all
  ignoredFix?: IgnoredFix // ignoreMajor and the cooldown both hold back a version that fixes it
  notOfferedFix?: NotOfferedFix // A version that inup does not offer fixes it
}

/** A version the release-age cooldown holds back, as of the scan. */
export interface HeldVersion {
  version: string
  publishedAt: string // ISO publish time of that version
  ageMinutes: number // How old it was when the scan ran
  /**
   * Minutes until this version clears the window, as of the scan. Answers the question the
   * hold immediately raises — "so when can I have it?" — without the reader having to
   * subtract the age from a window they may not have configured themselves. Like
   * `ageMinutes`, it is a snapshot: it is measured against the clock at scan time.
   */
  eligibleInMinutes: number
}

/** A held version, and what to do to get it before the cooldown lets it through. */
export interface HeldUpgrade extends HeldVersion {
  takeEarly: string // `add "react@19.0.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml`
}

/** What a held version does about the advisories of a package. */
export interface FixedAdvisories {
  clears: number // How many of the package's advisories it doesn't have
  adds?: number // How many it has that the package doesn't, when there are any
}

/** The held version that fixes a known vulnerability nothing on offer fixes. */
export interface HeldFix extends HeldUpgrade, FixedAdvisories {}

/** The same for a version that ignoreMajor rules out as well, so waiting is not enough. */
export interface IgnoredFix extends HeldVersion, FixedAdvisories {}

/**
 * A newer version that is not on offer, because the registry's `latest` tag is on an older one, its
 * author deprecated it while another one fits, it is a prerelease, or there is a newer one.
 */
export interface NotOffered {
  version: string
  reason: 'aboveLatestTag' | 'deprecated' | 'prerelease' | 'otherChannel' | 'notNewest'
  latestTag?: string // With aboveLatestTag: the version the tag is on
  deprecated?: string // What its author says, if it is deprecated, whatever the reason is
  inCooldown?: true // The release-age cooldown would hold it back as well. Only known of a fix
  majorIgnored?: true // And so would ignoreMajor. Only known of a fix
}

/** The same for one that fixes a known vulnerability nothing on offer fixes. */
export interface NotOfferedFix extends NotOffered, FixedAdvisories {}

/** The list that exempts packages from the cooldown in effect. */
export interface ReleaseAgeExcludeSetting {
  key: string // As it is spelled there: `minimumReleaseAgeExclude`, `npmPreapprovedPackages`, …
  file: string
  takesVersions: boolean // `name@1.2.3` works; npm takes names only
}

/**
 * The package manager's own cooldown, for a run whose cooldown was set somewhere else (a flag, the
 * inup config file). The install obeys it all the same.
 */
export interface InstallReleaseAge {
  minutes: number
  exclude: string[] // Packages exempt from it, as in `minimumReleaseAgeExclude`
  excludeSetting: ReleaseAgeExcludeSetting
}

/**
 * Evidence that the release-age cooldown withheld one or more versions from this package.
 *
 * Present only when the cooldown actually changed what was on offer, so its presence alone
 * means "there is something newer that inup deliberately did not show you". Carried through
 * to the TUI badge, the --json report, and the GitHub Action PR body — a silent skip is
 * indistinguishable from being up to date, which is exactly the failure mode to avoid.
 */
export interface CooldownHold extends HeldVersion {
  // `version` is the newest one withheld: what you would have been offered
  count: number // How many versions in total were withheld
}

export interface PackageInfo {
  name: string
  currentVersion: string // Raw version specifier from package.json (with ^/~ prefixes)
  rangeVersion: string // Newest version the specifier's operator allows (the range target)
  latestVersion: string // Absolute latest version
  type: 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
  packageJsonPath: string // Path to the package.json file (pnpm-workspace.yaml for catalog entries)
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
  catalogEntries?: CatalogEntrySummary[] // Full contents of that catalog (for the info modal)
  catalogReferencedBy?: string[] // package.json paths that reference this catalog entry
  isOutdated: boolean
  hasRangeUpdate: boolean // If range version is different from current
  hasMajorUpdate: boolean // If latest is newer than the range target (beyond the declared range)
  majorIgnored?: boolean // Major update exists but is suppressed by the config file ignoreMajor
  description?: string // Package description from npm registry
  homepage?: string // Package homepage URL
  repository?: string // GitHub/repository URL for releases
  weeklyDownloads?: number // Weekly download count from npm
  author?: string // Package author
  license?: string // Package license
  deprecated?: string // npm deprecation message for the latest version, if any
  enginesNode?: string // declared engines.node range for the latest version, if any
  vulnerability?: VulnerabilitySummary // Security vulnerability info (loaded on demand)
  allVersions?: string[] // Up to the ones on offer, of the own channel: the skipped ones first, then the newest first
  skippedVersions?: string[] // Of those, the newer ones that are not for every target: deprecated, or a prerelease only the latest goes to
  notOffered?: NotOffered[] // What would be on offer otherwise, and why it is not
  newerVersions?: () => NotOffered[] // Every newer stable version, the lowest first, with why it isn't on offer in case it isn't
  heldByCooldown?: CooldownHold // A newer version exists but minimumReleaseAge withheld it
  heldUpgrades?: HeldUpgrade[] // All the versions heldByCooldown counts, the lowest first
  heldMajors?: HeldVersion[] // Not in those: the ones that ignoreMajor rules out as well, the lowest first
  installedInCooldown?: HeldVersion // Nothing is on offer, and the installed version is itself inside the cooldown
  patchPins?: string[] // Version selectors of the pnpm patches pinned to this package (`16.3.5`, `^2.0.0`)
  heldByPatch?: string // pnpm patch key (`next@16.3.5`) the --apply bump would orphan, so it is skipped
  applied?: string // The specifier --apply wrote for this declaration
  revertedByVerify?: string // The verify command this package's --apply upgrade failed, so it was put back
  installFailed?: true // With revertedByVerify: it was the install that failed, so the command never ran
  lookupFailed?: boolean // The registry returned nothing (network, auth, not found): updates unknown
  unpublished?: true // One of the repo's own packages: the registry has none, or another one
}

export type DependencyType =
  | 'dependencies'
  | 'devDependencies'
  | 'optionalDependencies'
  | 'peerDependencies'

export interface DependencyEntry {
  name: string
  version: string
  type: DependencyType
  packageJsonPath: string
  catalog?: string // pnpm catalog the range is defined in ('default' or a named catalog)
  catalogEntries?: CatalogEntrySummary[] // Full contents of that catalog (for the info modal)
  catalogReferencedBy?: string[] // package.json paths that reference this catalog entry
}

/** One entry of a pnpm catalog, as shown in the info modal's catalog listing. */
export interface CatalogEntrySummary {
  name: string
  range: string
}

export interface PackageUpgradeChoice {
  name: string
  packageJsonPath: string // File to upgrade (package.json, or pnpm-workspace.yaml for catalog entries)
  dependencyType: DependencyType
  upgradeType: 'none' | 'range' | 'latest'
  targetVersion: string
  currentVersionSpecifier: string // Original version specifier with prefix
  catalog?: string // pnpm catalog to write the new range to ('default' or a named catalog)
}

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun'

export interface PackageManagerInfo {
  name: PackageManager
  displayName: string
  lockFile: string
  workspaceFile: string | null
  installCommand: string
  /**
   * Install command used after inup writes upgrades to package.json. pnpm and yarn default to
   * frozen/immutable installs under CI (CI=true), which refuse to update the lockfile — the exact
   * thing an upgrade needs. This variant explicitly opts out so the lockfile is regenerated.
   * Falls back to `installCommand` when a manager has no such default (npm, bun).
   */
  writeInstallCommand?: string
  color: ChalkInstance
}

export interface VulnerabilityDisplayOptions {
  showPeerDependencyVulnerabilities?: boolean
  showOptionalDependencyVulnerabilities?: boolean
}

export interface UpgradeOptions extends VulnerabilityDisplayOptions {
  cwd?: string
  excludePatterns?: string[] // Path regexes to skip, matched from `cwd` (--exclude)
  configExclude?: { dir: string; patterns: string[] } // The config file's `exclude`, matched from its directory
  scanDirs?: string[] // Directory names to scan even if in the default skip list (from the config file)
  maxDepth?: number // Maximum package.json scan depth, defaults to 10
  packageManager?: PackageManager // Manual override for package manager
  ignorePackages?: string[] // Package names/patterns to ignore (from the config file or --ignore flag)
  onlyPackages?: string[] // Package names/patterns to limit the run to (`inup <packages…>` or `only` in the config file)
  ignoreMajorPackages?: string[] // Patterns whose major updates are suppressed (from the config file ignoreMajor)
  debug?: boolean // Write verbose debug log to <os tmpdir>/inup/inup-debug-YYYY-MM-DD.log
  saveExact?: boolean // Write bare versions instead of preserving the range prefix (^/~)
  /** @deprecated No-op: registry concurrency always adapts unless `concurrency` pins it. */
  adaptive?: boolean
  concurrency?: number // Pin registry fetch parallelism (1..24) and disable adaptation
  minimumReleaseAge?: number // Minutes a version must have been public before it's offered. 0/absent disables.
  minimumReleaseAgeExclude?: string[] // Package names/patterns exempt from minimumReleaseAge, optionally only at some versions (name@1.2.3)
  minimumReleaseAgeSource?: string // Where minimumReleaseAge was set, for reports: a flag, inup's config file or the package manager's
  minimumReleaseAgeExcludeSetting?: ReleaseAgeExcludeSetting // Where to exempt a package from it, for reports
  installReleaseAge?: InstallReleaseAge // What the package manager will hold back on top, for reports
  global?: boolean // `inup -g`: the packages are global installs listed in a throwaway manifest
  audit?: boolean // Check vulnerabilities on every run; false skips it (--no-audit). Defaults to true
  verify?: string // Command the upgrades must keep passing (--verify or the config file); the ones it fails are reverted
}

/**
 * Locally persisted network shape learned by the hill-climb concurrency
 * controller. A starting hypothesis for the next run — never a hard cap: the
 * controller re-validates it against live latency at run start and discards it
 * when the network regime changed (different location, VPN, tethering).
 */
export interface NetworkProfile {
  schemaVersion: 1
  /** Last stable HOLD limit the controller settled at. */
  learnedLimit: number
  /** Success-only single-attempt latency EWMA at the end of that run. */
  baselineLatencyMs: number
  /** Window goodput (completions/sec) at settle time; diagnostic only. */
  baselineGoodputRps: number
  /** Completions that informed the profile. */
  sampleCount: number
  /** ISO timestamp; profiles expire after a few days. */
  updatedAt: string
}

export interface PackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  packageManager?: string
  workspaces?: string[] | { packages: string[] }
  [key: string]: unknown
}

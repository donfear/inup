import type { HeldFix, IgnoredFix, NotOfferedFix, VulnerabilitySeverity } from '../../shared/types'

export interface HeadlessAdvisory {
  id: number
  title: string
  severity: VulnerabilitySeverity
  url: string
  vulnerableVersions: string // The affected semver range, with every release line that came up
  fixedByRange: boolean // The in-range target (`range`) is no longer affected
  fixedByLatest: boolean // The latest target (`latest`) is no longer affected
}

/** What the advisories of one version say, without what an upgrade does about them. */
export type VersionAdvisory = Omit<HeadlessAdvisory, 'fixedByRange' | 'fixedByLatest'>

export interface HeadlessVulnerability {
  count: number
  highestSeverity: VulnerabilitySeverity
  fixedByRange: boolean // The newest version in the current range has no known advisory
  fixedByLatest: boolean // The latest version has no known advisory
  fixUnknown?: true // The registry could not be asked about every newer version: a false above may mean unknown
  heldFix?: HeldFix // The release-age cooldown holds back a version that fixes what no upgrade on offer does
  ignoredFix?: IgnoredFix // The cooldown and ignoreMajor both hold back a version that fixes what nothing else does
  notOfferedFix?: NotOfferedFix // The same for a version that inup does not offer: see `notOffered` in the report
  advisories: HeadlessAdvisory[]
}

export interface PackageMetadata {
  description: string
  homepage?: string
  repository?: {
    url?: string
    type?: string
    directory?: string // Where the package lives in a repo with several
  }
  bugs?: {
    url?: string
  }
  keywords?: string[]
  author?: string
  license?: string
  latestChangelog?: string
  releaseNotes?: string
  weeklyDownloads?: number
  repositoryUrl?: string
  issuesUrl?: string
  npmUrl?: string
}

export interface ReleaseNotes {
  version: string
  notes: string // Markdown, written by the package's authors
  truncated?: true // Cut short for length
}

/** What changed between two versions of a package. */
export interface ReleaseHistory {
  name: string
  from: string
  to: string
  url?: string // Where the complete notes are
  breaking: string[] // Versions passed that break with the one before: a new major, or a new 0.y
  releases: ReleaseNotes[] // Oldest first
  omitted: string[] // Versions passed without notes here: none found, or left out for length
}

export interface GitHubRelease {
  tag_name?: string
  body?: string
  draft?: boolean
}

export interface PackageManifestInput {
  description?: unknown
  homepage?: unknown
  repository?: unknown
  bugs?: unknown
  keywords?: unknown
  author?: unknown
  license?: unknown
}

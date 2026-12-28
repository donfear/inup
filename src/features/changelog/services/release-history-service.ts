import * as semver from 'semver'
import { ResizableSemaphore } from '../../../shared/http/resizable-semaphore'
import { visibleText } from '../../../shared/untrusted-text'
import { isBreakingUpdate } from '../../../shared/versions'
import { GitHubClient } from '../clients/github-client'
import { NpmRegistryClient } from '../clients/npm-registry-client'
import { extractVersionSection } from '../parsers/changelog-parser'
import { extractReleaseNotesFromHtml } from '../parsers/github-release-html-parser'
import { mapPackageManifestToMetadata } from '../parsers/package-metadata'
import { notesByVersion, releaseTagsFor } from '../parsers/release-tags'
import type { PackageMetadata, ReleaseHistory, ReleaseNotes } from '../types'

// A dead host must not hold up a report. Long enough for a few requests in a row.
const FETCH_TIMEOUT_MS = 10_000

// Notes are read by people in a hurry and by agents that pay per word, so a history is a digest: a
// breaking release gets room for its migration notes, the others a summary, and the whole thing
// ends somewhere. What didn't fit is named, with the address of the rest.
const BREAKING_NOTES_CHARS = 8_000
const NOTES_CHARS = 2_000
const HISTORY_CHARS = 24_000

// Each page is a request, so only the releases that matter most are looked up one by one.
const RELEASE_PAGES = 5

// GitHub answers bursts with errors, and each history is several requests.
const HISTORIES_AT_ONCE = 6

/** An upgrade to read up on: `versions` are the package's published ones, in any order. */
export interface UpgradePath {
  name: string
  from: string
  to: string
  versions: string[]
}

/** Release notes for every version an upgrade passes through. */
export class ReleaseHistoryService {
  constructor(
    private readonly npmRegistryClient = new NpmRegistryClient(),
    private readonly githubClient = new GitHubClient()
  ) {}

  /** One history per upgrade, in the order given. */
  async fetchHistories(paths: UpgradePath[]): Promise<ReleaseHistory[]> {
    const slots = new ResizableSemaphore(HISTORIES_AT_ONCE)
    return Promise.all(
      paths.map(async (path) => {
        await slots.acquire()
        try {
          return await this.fetchHistory(path)
        } finally {
          slots.release()
        }
      })
    )
  }

  /** Never throws: versions whose notes could not be found are named in `omitted`. */
  async fetchHistory(path: UpgradePath): Promise<ReleaseHistory> {
    const { name, from, to } = path
    const passed = versionsPassed(path)
    const breaking = breakingVersions(from, passed)
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS)

    const manifest = await attempt(this.npmRegistryClient.fetchPackageManifest(name, to, signal))
    const metadata = manifest ? mapPackageManifestToMetadata(name, manifest) : null
    const found = metadata
      ? await this.findNotes(name, to, passed, breaking, metadata, signal)
      : new Map<string, string>()

    const releases = digest(passed, breaking, found)
    const kept = new Set(releases.map(({ version }) => version))
    return {
      name,
      from,
      to,
      url: addressOf(metadata),
      breaking: [...breaking],
      releases,
      omitted: passed.filter((version) => !kept.has(version)),
    }
  }

  private async findNotes(
    name: string,
    to: string,
    passed: string[],
    breaking: Set<string>,
    { repositoryUrl = '', repository }: PackageMetadata,
    signal: AbortSignal
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>()
    if (!repositoryUrl.includes('github.com')) return found
    const directory = repository?.directory

    // The changelog file first: one plain download with every version in it, while the API
    // allows only 60 anonymous requests an hour.
    const changelog =
      (await attempt(this.githubClient.fetchRawChangelog(repositoryUrl, signal, directory))) ?? ''
    for (const version of passed) {
      const section = extractVersionSection(changelog, version, Infinity)
      if (section) found.set(version, section)
    }
    // A changelog with the target in it is up to date. One without may have stopped years ago.
    if (!found.has(to)) {
      const releases = await attempt(this.githubClient.fetchReleases(repositoryUrl, signal))
      const released = notesByVersion(releases ?? [], name)
      for (const version of passed) {
        const notes = released.get(version)
        if (notes && !found.has(version)) found.set(version, notes)
      }
    }

    // Older than the changelog or the release list goes back, or out of API requests.
    const missing = passed.filter((v) => (v === to || breaking.has(v)) && !found.has(v))
    for (const version of missing.slice(-RELEASE_PAGES)) {
      const notes = await this.readReleasePage(repositoryUrl, name, version, directory, signal)
      if (notes) found.set(version, notes)
    }
    return found
  }

  private async readReleasePage(
    repositoryUrl: string,
    name: string,
    version: string,
    directory: string | undefined,
    signal: AbortSignal
  ): Promise<string | null> {
    for (const tag of releaseTagsFor(name, version, directory)) {
      const html = await attempt(this.githubClient.fetchReleasePageHtml(repositoryUrl, tag, signal))
      const notes = html ? extractReleaseNotesFromHtml(html) : null
      if (notes) return notes
    }
    return null
  }
}

/** The result, or null when it failed: a source that can't answer is one without the notes. */
async function attempt<T>(source: Promise<T | null>): Promise<T | null> {
  try {
    return await source
  } catch {
    return null
  }
}

/** The versions after `from` up to `to`, oldest first. Prereleases only count as the target. */
function versionsPassed({ from, to, versions }: UpgradePath): string[] {
  return versions
    .filter((v) => semver.gt(v, from) && semver.lte(v, to) && (v === to || !semver.prerelease(v)))
    .sort(semver.compare)
}

/** The versions that each break with the one before: where migration notes are. */
function breakingVersions(from: string, passed: string[]): Set<string> {
  const breaking = new Set<string>()
  let base = semver.parse(from, false, true)
  for (const version of passed) {
    if (!isBreakingUpdate(base, version)) continue
    breaking.add(version)
    base = semver.parse(version, false, true)
  }
  return breaking
}

/** Notes cut to size, oldest first. Breaking releases get their place before the newest others. */
function digest(
  passed: string[],
  breaking: Set<string>,
  found: Map<string, string>
): ReleaseNotes[] {
  const byImportance = [
    ...passed.filter((version) => breaking.has(version)),
    ...passed.filter((version) => !breaking.has(version)).reverse(),
  ]
  const kept: ReleaseNotes[] = []
  let room = HISTORY_CHARS
  for (const version of byImportance) {
    const text = tidy(found.get(version) ?? '')
    if (!text) continue
    const notes = cut(text, breaking.has(version) ? BREAKING_NOTES_CHARS : NOTES_CHARS)
    // Stops at the first that doesn't fit, so what is left out is the oldest, not a random gap.
    if (notes.length > room) break
    room -= notes.length
    kept.push({ version, notes, ...(notes.length < text.length ? { truncated: true } : {}) })
  }
  return kept.sort((a, b) => semver.compare(a.version, b.version))
}

/** At most `limit` characters, ending at a line break when there is one. */
function cut(text: string, limit: number): string {
  if (text.length <= limit) return text
  const head = text.slice(0, limit)
  const lineEnd = head.lastIndexOf('\n')
  return (lineEnd > 0 ? head.slice(0, lineEnd) : head).trimEnd()
}

/**
 * Release notes without what only costs space: generated changelogs are mostly links to commits and
 * issues. Links to anything else stay, since migration guides are among them.
 */
function tidy(notes: string): string {
  return visibleText(notes)
    .replace(/ ?\(?\[`?[0-9a-f]{7,40}`?\]\([^)\s]{0,300}\)\)?/g, '')
    .replace(/\[`?((?:#|@)[\w-]{1,60})`?\]\([^)\s]{0,300}\)/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Where to read on: the repo's releases, or the repo itself when it isn't on GitHub. */
function addressOf(metadata: PackageMetadata | null): string | undefined {
  if (!metadata?.repositoryUrl) return undefined
  return metadata.repositoryUrl.includes('github.com')
    ? metadata.releaseNotes
    : metadata.repositoryUrl
}

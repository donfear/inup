import * as semver from 'semver'
import { stripControlCharacters } from '../../../shared/terminal'
import { GitHubClient } from '../clients/github-client'
import { extractVersionSection } from '../parsers/changelog-parser'
import { extractReleaseNotesFromHtml } from '../parsers/github-release-html-parser'
import { notesByVersion, releaseTagsFor } from '../parsers/release-tags'
import type { PackageMetadataService } from './package-metadata-service'

const RELEASE_NOTES_FETCH_TIMEOUT_MS = 5000

export class ReleaseNotesService {
  private releaseNotesCache = new Map<string, string | null>()
  private releaseNotesInFlight = new Map<string, Promise<string | null>>()

  constructor(
    private readonly metadataService: PackageMetadataService,
    private readonly githubClient = new GitHubClient()
  ) {}

  async fetchReleaseNotesForVersion(
    packageName: string,
    version: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const cacheKey = `release-notes:${packageName}@${version}`

    const cached = this.releaseNotesCache.get(cacheKey)
    if (cached !== undefined) {
      return cached
    }

    const inFlight = this.releaseNotesInFlight.get(cacheKey)
    if (inFlight) {
      return await inFlight
    }

    const promise = this.doFetchReleaseNotes(packageName, version, signal)
      .then((result) => {
        this.releaseNotesCache.set(cacheKey, result)
        return result
      })
      .finally(() => {
        this.releaseNotesInFlight.delete(cacheKey)
      })

    this.releaseNotesInFlight.set(cacheKey, promise)
    return await promise
  }

  private async doFetchReleaseNotes(
    packageName: string,
    version: string,
    callerSignal?: AbortSignal
  ): Promise<string | null> {
    const timeoutSignal = AbortSignal.timeout(RELEASE_NOTES_FETCH_TIMEOUT_MS)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal

    signal.throwIfAborted()

    const metadata =
      this.metadataService.getCached(packageName, version) ??
      (await this.metadataService.fetchPackageMetadata(packageName, version, signal))
    const repoUrl = metadata?.repositoryUrl || ''

    if (repoUrl.includes('github.com')) {
      const directory = metadata?.repository?.directory
      for (const loadSource of this.getGitHubSources(
        repoUrl,
        packageName,
        version,
        directory,
        signal
      )) {
        const notes = await loadSource()
        // Release text is author-written and printed to the terminal, so escape sequences
        // and control characters go. That includes the `\r` of GitHub's CRLF line endings,
        // which jumps the cursor to column 0 and corrupts the modal layout.
        if (notes) return stripControlCharacters(notes)
      }
    }

    return null
  }

  private getGitHubSources(
    repoUrl: string,
    packageName: string,
    version: string,
    directory: string | undefined,
    signal: AbortSignal
  ): Array<() => Promise<string | null>> {
    const tags = releaseTagsFor(packageName, version, directory)
    // Scraped release page first (richer content than the API body), then the
    // release API by tag.
    const directReleaseSources = [
      () => this.fetchGitHubReleasePageNotes(repoUrl, tags, signal),
      () => this.fetchGitHubReleaseNotes(repoUrl, tags, signal),
    ]

    return [
      ...directReleaseSources,
      () => this.fetchGitHubReleaseListNotes(repoUrl, packageName, version, signal),
      () => this.fetchGitHubChangelogMd(repoUrl, version, directory, signal),
    ]
  }

  private async fetchGitHubReleasePageNotes(
    repoUrl: string,
    tags: string[],
    signal: AbortSignal
  ): Promise<string | null> {
    for (const tag of tags) {
      const html = await this.githubClient.fetchReleasePageHtml(repoUrl, tag, signal)
      if (!html) continue

      const extracted = extractReleaseNotesFromHtml(html)
      if (extracted) return extracted
    }

    return null
  }

  private async fetchGitHubReleaseNotes(
    repoUrl: string,
    tags: string[],
    signal: AbortSignal
  ): Promise<string | null> {
    for (const tag of tags) {
      const notes = await this.githubClient.fetchReleaseByTag(repoUrl, tag, signal)
      if (notes) return notes
    }

    return null
  }

  private async fetchGitHubReleaseListNotes(
    repoUrl: string,
    packageName: string,
    version: string,
    signal: AbortSignal
  ): Promise<string | null> {
    const releases = await this.githubClient.fetchReleases(repoUrl, signal)
    if (!releases) return null

    const normalizedVersion = semver.clean(version)
    if (!normalizedVersion) return null

    return notesByVersion(releases, packageName).get(normalizedVersion) ?? null
  }

  private async fetchGitHubChangelogMd(
    repoUrl: string,
    version: string,
    directory: string | undefined,
    signal: AbortSignal
  ): Promise<string | null> {
    const fullText = await this.githubClient.fetchRawChangelog(repoUrl, signal, directory)
    if (!fullText) return null

    return extractVersionSection(fullText, version)
  }
}

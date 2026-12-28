import * as semver from 'semver'
import { prereleasesFor } from './prerelease-channel'
import type { NotOffered, PackageInfo } from './types/domain'
import { findRangeTargetVersion, highestOverallVersion, type ParsedVersions } from './versions'

export interface Offers {
  /** The package with only the versions that may be offered, and the older ones. */
  data: ParsedVersions
  /** The newer versions left out because they are deprecated, the newest first. */
  deprecated: string[]
  /** What would have been offered otherwise, and why it is not. */
  notOffered: NotOffered[]
}

/**
 * Which versions somebody on `installed` may be offered at all. Everything that picks a version,
 * for the range, for the latest or for a fix, picks from these, and the cooldown comes after it.
 *
 * - Nothing above the registry's `latest` tag, as with npm and pnpm: it says which version the author
 *   means for everybody. Whoever is past it already doesn't go back, and then it says nothing.
 * - Prereleases only to a prerelease, and only of its own channel (see `prereleasesFor`).
 * - No deprecated version while there is one that isn't, from the version in use on.
 */
export function selectOffers(
  parsed: ParsedVersions,
  installed: semver.SemVer,
  specifier: string
): Offers {
  const published = parsed.prereleaseVersions ?? []
  const isPrerelease = installed.prerelease.length > 0
  const { own: prereleases, elsewhere } = isPrerelease
    ? prereleasesFor(installed, published)
    : { own: [] }
  const leftOut = new Set<string>()
  // The newest first: these prereleases are all older than any newer stable version.
  const newer: string[] = []
  for (const versions of [parsed.allVersions, prereleases]) {
    for (const version of versions) {
      const order = semver.parse(version)?.compare(installed)
      // `010.0.0` is a version to nobody.
      if (order === undefined) leftOut.add(version)
      else if (order > 0) newer.push(version)
      // A list can have thousands, and the newest are first.
      else break
    }
  }

  const { latestTag } = parsed
  const tag = latestTag !== undefined && semver.lte(installed, latestTag) ? latestTag : undefined
  const end = tag === undefined ? 0 : newer.findIndex((version) => semver.lte(version, tag))
  const above = newer.slice(0, end === -1 ? undefined : end)
  const within = newer.slice(above.length)

  const messages = new Map(
    parsed.deprecations?.flatMap(({ text, versions }) => versions.map((one) => [one, text]))
  )
  const isFine = (version: string) => !messages.has(version)
  const isPublished = [...parsed.allVersions, ...published].includes(installed.version)
  const firstFine =
    isPublished && isFine(installed.version) ? installed.version : within.filter(isFine).at(-1)
  const deprecated = within.filter(
    (version) => !isFine(version) && firstFine !== undefined && semver.gt(version, firstFine)
  )

  for (const version of [...above, ...deprecated]) leftOut.add(version)
  const rest = (versions: string[]) => versions.filter((version) => !leftOut.has(version))
  const [allVersions, prereleaseVersions] = [rest(parsed.allVersions), rest(prereleases)]

  const notOffered: NotOffered[] = []
  const newest = above.find(isFine)
  if (newest) notOffered.push({ version: newest, reason: 'aboveLatestTag', latestTag: tag })
  const wouldBe =
    deprecated.length > 0 ? [within[0], findRangeTargetVersion(specifier, within)] : []
  for (const version of deprecated.filter((one) => wouldBe.includes(one))) {
    notOffered.push({ version, reason: 'deprecated', deprecated: messages.get(version) })
  }
  // The tag can be on a prerelease of another channel, or there can be nothing else.
  const onlyPrereleases = !isPrerelease && parsed.allVersions.length === 0
  const prerelease = onlyPrereleases ? (tag ?? published[0]) : tag
  if (
    prerelease &&
    semver.prerelease(prerelease) &&
    ![installed.version, ...newer].includes(prerelease)
  ) {
    notOffered.push({ version: prerelease, reason: 'prerelease' })
  }

  const latestVersion = highestOverallVersion(allVersions, prereleaseVersions) ?? installed.version
  // Not once there is something newer to go to.
  if (elsewhere && elsewhere !== prerelease && semver.gt(elsewhere, latestVersion)) {
    notOffered.push({ version: elsewhere, reason: 'otherChannel' })
  }
  return {
    data: { ...parsed, latestVersion, allVersions, prereleaseVersions },
    deprecated,
    notOffered,
  }
}

/** Why a version is not offered, in the words of a report. */
export function describeNotOffered({
  reason,
  latestTag,
}: Pick<NotOffered, 'reason' | 'latestTag'>): string {
  if (reason === 'aboveLatestTag') return `above the registry's latest tag (${latestTag})`
  if (reason === 'otherChannel') return 'a prerelease of another channel'
  return reason === 'deprecated' ? 'deprecated' : 'a prerelease'
}

/** The block of a report about them, one line for each version however many files declare it. */
export function notOfferedLines(packages: PackageInfo[]): string[] {
  const lines = new Set(
    packages.flatMap(({ name, notOffered = [] }) =>
      notOffered.map((one) => `  ${name}  ${one.version}  ${describeNotOffered(one)}`)
    )
  )
  return lines.size > 0 ? [`Not offered (${lines.size}):`, ...lines] : []
}

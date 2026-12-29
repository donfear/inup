import * as semver from 'semver'
import { prereleasesFor } from './prerelease-channel'
import type { NotOffered, PackageInfo } from './types/domain'
import {
  findRangeTargetVersion,
  highestOverallVersion,
  notedVersions,
  type OfferedVersions,
  type ParsedVersions,
  placeOf,
} from './versions'

export interface Offers {
  /** The package with only the versions that may be offered, and the older ones. */
  data: OfferedVersions
  /** The newer versions left out because they are deprecated, the newest first. */
  deprecated: string[]
  /** What would have been offered otherwise, and why it is not. */
  notOffered: NotOffered[]
  /**
   * Every newer stable version, the lowest first, and why it is not on offer unless it is the one
   * for the range or the latest. Made on demand: only a vulnerability that nothing on offer fixes
   * asks for it.
   */
  newerVersions: () => NotOffered[]
}

/**
 * Which versions somebody on `installed` may be offered at all. Everything that picks a version,
 * for the range, for the latest or for a fix, picks from these, and the cooldown comes after it.
 *
 * - Nothing above the registry's `latest` tag, as with npm and pnpm: it says which version the author
 *   means for everybody. Whoever is past it already doesn't go back, and then it says nothing.
 * - Prereleases only to a prerelease, and only of its own channel (see `prereleasesFor`). Or the one
 *   the tag is on, while there is no newer stable version: that is the latest to its author.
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
    : { own: [], elsewhere: [] }
  const newerOf = (versions: string[]) =>
    versions.slice(
      0,
      placeOf(versions, (version) => version.compare(installed) <= 0)
    )
  // The newest first: these prereleases are all older than any newer stable version.
  const newer = [...newerOf(parsed.allVersions), ...newerOf(prereleases)]

  const { latestTag } = parsed
  const tag = latestTag !== undefined && semver.lte(installed, latestTag) ? latestTag : undefined
  const end = tag === undefined ? 0 : placeOf(newer, (version) => version.compare(tag) <= 0)
  const [above, within] = [newer.slice(0, end), newer.slice(end)]

  const messages = deprecationsOf(parsed)
  const isFine = (version: string) => !messages.has(version)
  let deprecated: string[] = []
  let isAllDeprecated = false
  if (messages.size > 0) {
    // Those that come after one that isn't deprecated, from the version in use on.
    const isInUseFine =
      isFine(installed.version) && notedVersions(parsed).includes(installed.version)
    const firstFine = isInUseFine ? within.length : within.map(isFine).lastIndexOf(true)
    isAllDeprecated = firstFine < 0
    deprecated = within.slice(0, Math.max(firstFine, 0)).filter((version) => !isFine(version))
  }

  const leftOut = new Set([...above, ...deprecated])
  const rest = (versions: string[]) =>
    leftOut.size > 0 ? versions.filter((version) => !leftOut.has(version)) : versions
  const [allVersions, prereleaseVersions] = [rest(parsed.allVersions), rest(prereleases)]

  const notOffered: NotOffered[] = []
  const newest = above.find(isFine)
  if (newest) notOffered.push({ version: newest, reason: 'aboveLatestTag', latestTag: tag })
  const wouldBe =
    deprecated.length > 0 ? [within[0], findRangeTargetVersion(specifier, within)] : []
  for (const version of deprecated.filter((one) => wouldBe.includes(one))) {
    notOffered.push({ version, reason: 'deprecated', deprecated: messages.get(version) })
  }
  // The tag can be on a prerelease that is none of these, or there can be nothing else.
  const onlyPrereleases = !isPrerelease && parsed.allVersions.length === 0
  const tagged = onlyPrereleases ? (tag ?? published[0]) : tag
  let taggedPrerelease: string | undefined
  if (
    tagged &&
    semver.prerelease(tagged) &&
    // Not one of its own channel, which is an update like any other or the ceiling. Nor one of two
    // builds with a hash: nobody can say which is newer, the tag or not.
    (!isPrerelease || semver.parse(tagged)?.compareMain(installed) || elsewhere.includes(tagged))
  ) {
    const message = messages.get(tagged)
    const isStableNewer = allVersions.length > 0 && semver.gt(allVersions[0], installed)
    if (isPrerelease && !isStableNewer && (!message || isAllDeprecated)) {
      taggedPrerelease = tagged
    } else {
      notOffered.push({
        version: tagged,
        ...(isPrerelease && message
          ? { reason: 'deprecated', deprecated: message }
          : { reason: 'prerelease' }),
      })
    }
  }

  const latestVersion =
    taggedPrerelease ?? highestOverallVersion(allVersions, prereleaseVersions) ?? installed.version
  // Not once there is something newer to go to.
  const other = elsewhere.find(isFine) ?? elsewhere[0]
  if (other && other !== tagged && semver.gt(other, latestVersion)) {
    const message = messages.get(other)
    notOffered.push({
      version: other,
      reason: 'otherChannel',
      ...(message ? { deprecated: message } : {}),
    })
  }

  const newerVersions = () => {
    const skipped = new Set(deprecated)
    const pastTag = new Set(above)
    // A version without a hyphen is no prerelease, and there is nothing to read to know it.
    const stable = newer.filter(
      (version) => !version.includes('-') || semver.prerelease(version) === null
    )
    return stable.reverse().map((version): NotOffered => {
      const message = messages.get(version)
      return {
        version,
        ...(pastTag.has(version)
          ? { reason: 'aboveLatestTag', latestTag: tag }
          : { reason: skipped.has(version) ? 'deprecated' : 'notNewest' }),
        ...(message ? { deprecated: message } : {}),
      }
    })
  }

  const { deprecations: _, engines: __, ...others } = parsed
  return {
    data: { ...others, latestVersion, allVersions, prereleaseVersions, taggedPrerelease },
    deprecated,
    notOffered,
    newerVersions,
  }
}

/** The message of every deprecated version. Most packages have none. */
function deprecationsOf(parsed: ParsedVersions): Map<string, string> {
  if (!parsed.deprecations) return new Map()
  const all = notedVersions(parsed)
  return new Map(
    parsed.deprecations.flatMap(({ text, runs }) =>
      runs.flatMap(([from, to]) =>
        all.slice(from, to).map((version): [string, string] => [version, text])
      )
    )
  )
}

/** Why a version is not offered, in the words of a report. */
export function describeNotOffered({
  reason,
  latestTag,
  deprecated,
  inCooldown,
  majorIgnored,
}: Omit<NotOffered, 'version'>): string {
  const why = {
    aboveLatestTag: `above the registry's latest tag (${latestTag})`,
    deprecated: 'deprecated',
    prerelease: 'a prerelease',
    otherChannel: 'a prerelease of another channel',
    notNewest: 'not the newest version',
  }
  const reasons = [
    why[reason],
    ...(inCooldown ? ['still inside the cooldown'] : []),
    ...(majorIgnored ? ['held back by ignoreMajor'] : []),
    ...(deprecated && reason !== 'deprecated' ? ['deprecated'] : []),
  ]
  const last = reasons.pop()
  return reasons.length > 0 ? `${reasons.join(', ')} and ${last}` : `${last}`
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

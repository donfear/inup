import * as semver from 'semver'
import { placeOf } from './versions'

/** Which words follow another in the life of a release. All others are channels of their own. */
const NEXT_STAGES = new Map([
  ['alpha', ['beta', 'gamma', 'rc']],
  ['beta', ['gamma', 'rc']],
  ['gamma', ['rc']],
  ['next', ['rc']],
])
const STAGES = [...NEXT_STAGES.keys(), 'rc']

const isNumber = (part: string) => /^\d+$/.test(part)
/** The short or full hash of a commit, also as `git describe` writes it. */
const isHash = (part: string) => /^g?(?=.*[a-f])[\da-f]{6,40}$/.test(part)
/** 20261111, 20261111093015, or a time in seconds or milliseconds. */
const isDate = (part: string) => /^(20\d{6}(\d{4}|\d{6})?|1\d{9}(\d{3})?)$/.test(part)

/** `canary-1620f7b9-20261111` and `rc1` in their parts: words, numbers and hashes. */
function partsOf(version: semver.SemVer): string[] {
  return version.prerelease
    .flatMap((part) => String(part).split('-'))
    .flatMap((part) => (!isHash(part) && /^([a-z]+)(\d{1,3})$/i.exec(part)?.slice(1)) || part)
}

/** The words after a place, which have to be the same: `next.4.with-local-changes` is no next.4. */
const wordsAfter = (parts: string[], index: number) =>
  parts
    .slice(index + 1)
    .filter((part) => !isNumber(part) && !isHash(part))
    .join()

/** Some hashes have no letter in them. The other builds show what stands in that place. */
const isMaybeHash = (part: string, index: number, hashPlaces: Set<number>) =>
  part.length >= 6 && isNumber(part) && hashPlaces.has(index)

/**
 * Whether the build with the parts `to` came after the one with the parts `from`. `hashPlaces` are
 * the places where one of the other builds has a hash.
 */
function follows(from: string[], to: string[], hashPlaces: Set<number>): boolean {
  const index = to.findIndex((part, i) => part !== from[i])
  if (index === -1 || wordsAfter(from, index) !== wordsAfter(to, index)) return false
  const [before, after] = [from[index], to[index]]
  if (before === undefined) return isNumber(after)
  if (!isNumber(before) || !isNumber(after)) {
    return NEXT_STAGES.get(before.toLowerCase())?.includes(after.toLowerCase()) ?? false
  }
  const lead = to[index - 1]?.toLowerCase() ?? ''
  // The number of a pull request says nothing about when it was built.
  if (Number(after) <= Number(before) || lead === 'pr') return false
  if (isDate(before) && isDate(after)) return true
  if (isMaybeHash(after, index, hashPlaces)) return false
  // `canary.23096.df8dd7a` is a pull request and a commit, `beta.2-5e64efc` the second beta.
  return STAGES.includes(lead) || !to.slice(index).some(isHash)
}

export interface Prereleases {
  /** Those of the same channel, or of its next stages, and all that are older. */
  own: string[]
  /** Those of other channels that come after the installed version, the newest first. */
  elsewhere: string[]
}

/**
 * The prereleases of the major.minor.patch that somebody on the prerelease `installed` is on. By
 * semver's rules `canary-2363bc2b-20261105` comes after `canary-1620f7b9-20261111`, because of the
 * hash. A hash says nothing about time, nor does the number of a pull request, so such builds are in
 * neither of the two when they are not older. The name of another channel says nothing either, but
 * there somebody can look which of the two is newer.
 *
 * `prereleases` has the newest first.
 */
export function prereleasesFor(installed: semver.SemVer, prereleases: string[]): Prereleases {
  const line = prereleases
    .slice(
      placeOf(prereleases, (version) => version.compareMain(installed) <= 0),
      placeOf(prereleases, (version) => version.compareMain(installed) < 0)
    )
    .map((version) => {
      const parsed = new semver.SemVer(version)
      return { version, parsed, parts: partsOf(parsed) }
    })
  const from = partsOf(installed)
  const hashPlaces = new Set(
    line.flatMap(({ parts }) => parts.flatMap((part, index) => (isHash(part) ? [index] : [])))
  )
  const own: string[] = []
  const elsewhere: string[] = []
  for (const { version, parsed, parts } of line) {
    if (parsed.compare(installed) <= 0 || follows(from, parts, hashPlaces)) own.push(version)
    else if (hasOrder(parts, hashPlaces)) elsewhere.push(version)
  }
  return { own, elsewhere }
}

/** Whether nothing in a version is a hash or the number of a pull request. */
function hasOrder(parts: string[], hashPlaces: Set<number>): boolean {
  return !parts.some(
    (part, index) =>
      isHash(part) ||
      part.toLowerCase() === 'pr' ||
      (!isDate(part) && isMaybeHash(part, index, hashPlaces))
  )
}

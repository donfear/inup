import * as semver from 'semver'
import { extractEnginesNode, normalizeDeprecatedMessage } from './manifest'

export function toComparableVersion(version: string): string | null {
  const validVersion = semver.valid(version)
  if (validVersion) return validVersion
  const coerced = semver.coerce(version)
  return coerced ? coerced.version : null
}

/**
 * What the manifests of some versions say, once for all that say the same. Every run reads this for
 * every package, and a range stays the same for hundreds of versions: so these are places, from the
 * first to before the second, in `allVersions` with `prereleaseVersions` after it.
 */
export interface VersionNote {
  text: string
  runs: Array<[from: number, to: number]>
}

export interface ParsedVersions {
  latestVersion: string
  /** The stable versions, sorted descending. From `parseVersions` semver can read all of them. */
  allVersions: string[]
  // Prerelease versions (any tag: alpha/beta/rc/preview/…), sorted descending.
  // Optional so callers tolerate data from sources that never carried it
  // (hand-built fixtures, failed-fetch fallbacks).
  prereleaseVersions?: string[]
  /**
   * The version the registry's `latest` tag is on: the one the author means for everybody. Absent
   * when there is no such tag, or it names a version that isn't there.
   */
  latestTag?: string
  /** npm deprecation messages, of all versions in the lists above. See `noteOn`. */
  deprecations?: VersionNote[]
  /** `engines.node` ranges of the stable versions, or of the prereleases when there are no others. */
  engines?: VersionNote[]
  /**
   * ISO publish timestamp per version, from the packument's `time` field. Only present when the
   * FULL packument was fetched (the abbreviated install-v1 format has no `time`), i.e. when a
   * release-age policy is active. Restricted to the versions in `allVersions` and
   * `prereleaseVersions`.
   */
  publishTimes?: Record<string, string>
  /**
   * When the package last changed, from the abbreviated document's `modified`; the full one has it
   * under `time`. Registry text as it came: only good to be read as a date.
   */
  modified?: string
}

/**
 * The versions that somebody may be offered: see `selectOffers`. Without the notes, whose places are
 * those of all versions.
 */
export interface OfferedVersions extends Omit<ParsedVersions, 'deprecations' | 'engines'> {
  /**
   * For somebody on a prerelease: the one that the latest tag is on, when that is of another version
   * or channel, and there is no newer stable version. Only the latest goes there, never the range.
   */
  taggedPrerelease?: string
}

export function parseVersions(raw: string): ParsedVersions {
  const data = JSON.parse(raw) as {
    'dist-tags'?: { latest?: unknown } | null
    versions?: Record<string, unknown>
    time?: Record<string, string>
    modified?: unknown
  }
  const versions = data.versions || {}
  const versionKeys = Object.keys(versions)
  // Stable versions only — prereleases are kept in their own list so they are
  // never offered to users on a stable version. The strict x.y.z shape also
  // keeps build-metadata variants (1.0.0+build) out of the stable pool, and
  // versions that no package manager can read (010.0.0).
  const stableKeys: string[] = []
  const otherKeys: string[] = []
  for (const key of versionKeys) {
    if (/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(key)) stableKeys.push(key)
    else otherKeys.push(key)
  }
  const allVersions = sortStableDescending(stableKeys)
  // A strict x.y.z is never a prerelease, so only the other keys need a full parse.
  const prereleaseVersions = sortPrereleasesDescending(otherKeys)
  // A package that has only ever published prereleases still has a meaningful
  // latest; without this fallback it would be reported as unavailable.
  const latestVersion =
    allVersions.length > 0
      ? allVersions[0]
      : prereleaseVersions.length > 0
        ? prereleaseVersions[0]
        : 'unknown'

  // Publish times exist only in the full packument; keep just the entries for versions we track
  // (`time` also carries 'created'/'modified' and prerelease keys).
  //
  // Stays UNDEFINED when no tracked version got a usable timestamp, even if `time` itself was
  // present. An empty map is not "publish times we happen to have none of" — it is no publish
  // times at all, and the release-age cooldown keys both its fail-open shortcut and its
  // "could this control act?" diagnostic off this field being absent.
  let publishTimes: Record<string, string> | undefined
  if (data.time) {
    const collected: Record<string, string> = {}
    for (const version of [...allVersions, ...prereleaseVersions]) {
      const publishedAt = data.time[version]
      if (typeof publishedAt === 'string') {
        collected[version] = publishedAt
      }
    }
    if (Object.keys(collected).length > 0) publishTimes = collected
  }

  // A tag may be left over from a version that was unpublished, or be anything at all on a registry
  // that isn't npm's.
  const tag = data['dist-tags']?.latest
  const latestTag =
    typeof tag === 'string' && Object.hasOwn(versions, tag) && semver.valid(tag) !== null
      ? tag
      : undefined

  // Straight from the abbreviated packument, no extra request.
  const manifest = (version: string) =>
    versions[version] as { deprecated?: unknown; engines?: unknown } | null
  const deprecations = collectNotes([...allVersions, ...prereleaseVersions], (version) =>
    normalizeDeprecatedMessage(manifest(version)?.deprecated)
  )
  const engines = collectNotes(
    allVersions.length > 0 ? allVersions : prereleaseVersions,
    (version) => extractEnginesNode(manifest(version)?.engines)
  )

  return {
    latestVersion,
    allVersions,
    prereleaseVersions,
    latestTag,
    deprecations,
    engines,
    modified: typeof data.modified === 'string' ? data.modified : undefined,
    publishTimes,
  }
}

function collectNotes(
  versions: string[],
  textOf: (version: string) => string | undefined
): VersionNote[] | undefined {
  const byText = new Map<string, VersionNote['runs']>()
  versions.forEach((version, place) => {
    const text = textOf(version)
    if (text === undefined) return
    const runs = byText.get(text)
    const last = runs?.at(-1)
    if (last?.[1] === place) last[1]++
    else if (runs) runs.push([place, place + 1])
    else byText.set(text, [[place, place + 1]])
  })
  if (byText.size === 0) return undefined
  return Array.from(byText, ([text, runs]) => ({ text, runs }))
}

/** The versions that the places in a note count, in that order. */
export function notedVersions({ allVersions, prereleaseVersions = [] }: ParsedVersions): string[] {
  return [...allVersions, ...prereleaseVersions]
}

/** What the notes say about one version. `parsed` has to have all versions, as `parseVersions` does. */
export function noteOn(
  parsed: ParsedVersions,
  about: 'deprecations' | 'engines',
  version: string
): string | undefined {
  const notes = parsed[about]
  if (!notes) return undefined
  const place = notedVersions(parsed).indexOf(version)
  return notes.find(({ runs }) => runs.some(([from, to]) => from <= place && place < to))?.text
}

/**
 * Where in `newestFirst` those begin that `isPast` holds for, as it does for all that are older than
 * one of them. A list can have thousands, and this reads a dozen. What semver can't read counts for
 * neither side: a list can end up with one before the place.
 */
export function placeOf(
  newestFirst: string[],
  isPast: (version: semver.SemVer) => boolean
): number {
  let [from, to] = [0, newestFirst.length]
  while (from < to) {
    const middle = (from + to) >> 1
    let probe = middle
    let version = semver.parse(newestFirst[probe])
    while (!version && probe + 1 < to) version = semver.parse(newestFirst[++probe])
    if (!version || isPast(version)) to = middle
    else from = probe + 1
  }
  return from
}

// A packument can list thousands of versions, and `sort(semver.rcompare)` parses both sides of
// every comparison — n·log n parses where n will do. These sorts parse each version once and
// order exactly as `sort(semver.rcompare)` does, ties included (Array#sort is stable).

/** Strict `x.y.z` versions, newest first, without those that semver has no numbers for. */
function sortStableDescending(versions: string[]): string[] {
  const parsed = versions.flatMap((version) => {
    const [major, minor, patch] = version.split('.').map(Number)
    // An unsafe integer is one from 2^53 on, and semver stops there too.
    const isReadable = [major, minor, patch].every(Number.isSafeInteger)
    return isReadable ? [{ version, major, minor, patch }] : []
  })
  parsed.sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch)
  return parsed.map((entry) => entry.version)
}

/** The keys that are valid prerelease versions, newest first. */
function sortPrereleasesDescending(keys: string[]): string[] {
  const parsed: Array<{ key: string; version: semver.SemVer }> = []
  for (const key of keys) {
    const version = semver.parse(key)
    if (version !== null && version.prerelease.length > 0) parsed.push({ key, version })
  }
  parsed.sort((a, b) => b.version.compare(a.version))
  return parsed.map((entry) => entry.key)
}

/**
 * Extract the concrete installed version from a package.json specifier without
 * losing a prerelease tag: semver.coerce('^1.0.0-beta.2') drops the '-beta.2',
 * so ranges go through minVersion first. coerce stays as the last resort for
 * malformed input. Note: for open ranges like '>2.0.0' minVersion yields 2.0.1
 * (the lowest version actually allowed) where coerce yielded 2.0.0.
 */
export function parseCurrentVersion(specifier: string): semver.SemVer | null {
  const known = parsedSpecifiers.get(specifier)
  if (known !== undefined) return known
  const version = parseSpecifier(specifier)
  parsedSpecifiers.set(specifier, version)
  return version
}

/** A monorepo has the same few specifiers in thousands of places, and each is compared many times. */
const parsedSpecifiers = new Map<string, semver.SemVer | null>()

function parseSpecifier(specifier: string): semver.SemVer | null {
  const trimmed = specifier.trim()
  // Pure wildcards ('x', 'x.x', '*', '') pin nothing — minVersion would
  // resolve them to 0.0.0 and flag every such dep as outdated (and a later
  // applyVersionPrefix would write garbage like 'x2.5.1'). coerce returned
  // null for these; keep that contract.
  if (/^[xX*\s.]*$/.test(trimmed)) return null
  const exact = semver.valid(trimmed)
  if (exact) return semver.parse(exact)
  try {
    const min = semver.minVersion(specifier)
    if (min) return min
  } catch {
    // Not a parseable range — fall through to coerce.
  }
  return semver.coerce(specifier)
}

/**
 * `range` on one line, or undefined when it isn't one. Ranges come from strangers, and semver's loose
 * reading drops every word it doesn't know: a whole paragraph after `>=18` would pass for a range.
 */
export function cleanRange(range: string): string | undefined {
  const line = range.replace(/\s+/g, ' ').trim()
  return line !== '' && semver.validRange(line) !== null ? line : undefined
}

/**
 * Build the pool of upgrade candidates for one dependency.
 * Stable current version: the stable list, untouched — prereleases stay invisible.
 * Prerelease current version: stable list plus prereleases sharing the current
 * major.minor.patch tuple, matching npm range semantics ('^1.0.0-beta.2'
 * satisfies '1.0.0-rc.3' but never '1.1.0-alpha.1'). Result stays descending.
 */
export function buildRangeCandidates(
  current: semver.SemVer | null,
  allVersions: string[],
  prereleaseVersions?: string[]
): string[] {
  if (!current || current.prerelease.length === 0 || !prereleaseVersions?.length) {
    return allVersions
  }
  const sameTuple = prereleaseVersions.filter((v) => {
    const parsed = semver.parse(v)
    return (
      parsed !== null &&
      parsed.major === current.major &&
      parsed.minor === current.minor &&
      parsed.patch === current.patch
    )
  })
  if (sameTuple.length === 0) {
    return allVersions
  }
  return [...allVersions, ...sameTuple].sort(semver.rcompare)
}

/**
 * Highest version across the stable and prerelease lists (both descending, so
 * only the heads are compared). Used as the effective latest when the current
 * version is a prerelease: the user opted into the prerelease channel.
 */
export function highestOverallVersion(
  allVersions: string[],
  prereleaseVersions?: string[]
): string | null {
  const stable = allVersions[0] ?? null
  const pre = prereleaseVersions?.[0] ?? null
  if (stable === null) return pre
  if (pre === null) return stable
  return semver.gt(pre, stable) ? pre : stable
}

/** A version the cooldown withheld, carrying the timestamp that caused it to be withheld. */
export interface WithheldVersion {
  version: string
  publishedAt: string
}

export interface ReleaseAgePartition {
  eligible: string[]
  withheld: WithheldVersion[]
}

/**
 * Split versions into those old enough to offer and those still inside the cooldown window
 * (`minimumReleaseAge`, minutes).
 *
 * This is a supply-chain guard: freshly published versions are the ones most likely to be a
 * compromised release nobody has caught yet. Versions without a parsable publish timestamp
 * stay ELIGIBLE — the policy only acts on positive evidence, so a registry that doesn't
 * expose `time` degrades to a no-op rather than hiding every version.
 *
 * Withheld entries carry their timestamp rather than requiring a second lookup, so callers
 * reporting what was held cannot end up re-checking a value already known to exist.
 */
export function partitionVersionsByReleaseAge(
  versions: string[],
  publishTimes: Record<string, string> | undefined,
  minimumReleaseAgeMinutes: number,
  now: number = Date.now()
): ReleaseAgePartition {
  if (!publishTimes) return { eligible: versions, withheld: [] }

  const cutoff = now - minimumReleaseAgeMinutes * 60_000
  const eligible: string[] = []
  const withheld: WithheldVersion[] = []
  for (const version of versions) {
    const publishedAt = publishTimes[version]
    const timestamp = publishedAt === undefined ? Number.NaN : Date.parse(publishedAt)
    if (publishedAt === undefined || Number.isNaN(timestamp) || timestamp <= cutoff) {
      eligible.push(version)
    } else {
      withheld.push({ version, publishedAt })
    }
  }
  return { eligible, withheld }
}

/**
 * The first version a caret range treats as breaking for `version`: its next major — or, below
 * 1.0.0, where the leftmost non-zero part carries breaking changes, the next 0.y minor (the next
 * patch for 0.0.z). The `-0` makes it an exclusive bound that also shuts out that line's own
 * prereleases, like npm's own `<2.0.0-0`.
 */
function nextBreakingVersion({ major, minor, patch }: semver.SemVer): string {
  if (major > 0) return `${major + 1}.0.0-0`
  if (minor > 0) return `0.${minor + 1}.0-0`
  return `0.0.${patch + 1}-0`
}

/**
 * Whether `version` breaks compatibility with the installed version under semver's caret rules:
 * a new major, a new 0.y minor, or a new 0.0.z patch. This is what the config file `ignoreMajor`
 * suppresses.
 */
export function isBreakingUpdate(installed: semver.SemVer, version: string): boolean {
  return semver.gte(version, nextBreakingVersion(installed))
}

/**
 * `isBreakingUpdate` for two specifiers as a manifest has them. Leaving the declared range is not
 * enough: `~1.2.3` → 1.9.0 breaks nothing.
 */
export function isBreakingUpgrade(from: string, to: string): boolean {
  const installed = parseCurrentVersion(from)
  const target = parseCurrentVersion(to)
  return installed !== null && target !== null && isBreakingUpdate(installed, target.version)
}

/** The first version outside `installed`'s own major.minor line, which is as far as `~` goes. */
function nextMinorVersion({ major, minor }: semver.SemVer): string {
  return `${major}.${minor + 1}.0-0`
}

/**
 * Exclusive upper bound of the range target. Only simple specifiers (isSimpleVersionSpecifier) are
 * ever resolved, so the first character is the operator:
 * - `~1.2.3` → 1.3.0-0 (same major.minor). Of 0.0.z it allows breaking versions, and so does this:
 *   the package manager installs them for that range anyway. Not with `holdBreaking`.
 * - everything else → the next breaking version. That is what `^` means, and how far a version
 *   that is pinned, or has no upper bound, can move without breaking: `1.2.3` → 2.0.0-0,
 *   `0.2.3` → 0.3.0-0, `0.0.3` → 0.0.4-0 (itself)
 */
function rangeTargetCeiling(
  specifier: string,
  installed: semver.SemVer,
  holdBreaking: boolean
): string {
  const breaking = nextBreakingVersion(installed)
  if (!specifier.startsWith('~')) return breaking
  const nextMinor = nextMinorVersion(installed)
  return holdBreaking && semver.lt(breaking, nextMinor) ? breaking : nextMinor
}

/**
 * Newest candidate above the installed version and below `ceiling` (exclusive), by semver
 * precedence, so prereleases rank natively (1.0.0-beta.2 < 1.0.0-rc.3 < 1.0.0).
 *
 * The candidates have to be the newest first, as the lists of `parseVersions` are: everything that
 * is new enough to be out of reach is skipped by a binary search, and the first that fits is it.
 */
function newestBelow(
  installed: semver.SemVer,
  newestFirst: string[],
  ceiling: string
): string | null {
  const upperBound = new semver.SemVer(ceiling)
  const start = placeOf(newestFirst, (version) => version.compare(upperBound) < 0)
  for (let place = start; place < newestFirst.length; place++) {
    const version = semver.parse(newestFirst[place])
    if (!version) continue
    if (version.compare(installed) <= 0) return null
    // A stable install is never offered a prerelease, even if one leaks into the list.
    if (installed.prerelease.length === 0 && version.prerelease.length > 0) continue
    return newestFirst[place]
  }
  return null
}

/**
 * The range target: what the "range" column offers, what `--apply --target minor` writes and
 * what the GitHub Action applies unattended. The newest candidate the specifier's operator
 * allows (see `rangeTargetCeiling`), or null when nothing newer is in reach. Prerelease installs
 * get npm range semantics from their candidate pool (`buildRangeCandidates`). `holdBreaking` is for
 * packages the config file's `ignoreMajor` names.
 */
export function findRangeTargetVersion(
  specifier: string,
  newestFirst: string[],
  holdBreaking = false
): string | null {
  const installed = parseCurrentVersion(specifier)
  if (!installed) {
    return null
  }
  return newestBelow(installed, newestFirst, rangeTargetCeiling(specifier, installed, holdBreaking))
}

/**
 * Find the highest patch version in the installed version's own major.minor line.
 * This is the `--target patch` policy: never crosses a minor (or major) boundary, and never
 * takes what the range target would not — for `0.0.3` and `^0.0.3` every newer patch is breaking.
 */
export function findHighestPatchVersion(
  installedVersion: string,
  newestFirst: string[],
  holdBreaking = false
): string | null {
  const installed = parseCurrentVersion(installedVersion)
  if (!installed) {
    return null
  }
  const nextMinor = nextMinorVersion(installed)
  const rangeCeiling = rangeTargetCeiling(installedVersion, installed, holdBreaking)
  return newestBelow(
    installed,
    newestFirst,
    semver.lt(rangeCeiling, nextMinor) ? rangeCeiling : nextMinor
  )
}

/**
 * One full version, bare or behind `^`, `~`, `>=` or `=` (a leading `v` is tolerated, as npm
 * does). The capture is checked with semver.valid, which rejects partials, x-ranges and tags.
 */
const SIMPLE_SPECIFIER = /^(?:\^|~|>=|=)?(v?\d\S*)$/

/**
 * Whether inup can upgrade this specifier by swapping in a new version and keeping the prefix.
 * Only a single simple comparator keeps its meaning that way. `||` unions, hyphen and x-ranges,
 * partials and tags would lose a bound or turn into an exact pin; `>` would exclude the new
 * version itself and `<`/`<=` are ceilings, not floors; protocols, git refs and paths
 * (`workspace:`, `npm:`, `patch:`, `jsr:`, `user/repo#v1.2.3`, `../pkg`, …) are not registry
 * versions at all. All of those are left exactly as written.
 */
export function isSimpleVersionSpecifier(specifier: string): boolean {
  const match = SIMPLE_SPECIFIER.exec(specifier)
  return match !== null && semver.valid(match[1]) !== null
}

/**
 * Whether a specifier that inup doesn't rewrite still names versions of a registry package: `1.x`,
 * `^1.2`, `a || b`, `>=1 <2`. Those are the ones it has to say it didn't check. Not `*` and `x`,
 * which take any version, and nothing that isn't a range: tags, protocols, git and paths.
 */
export function isUncheckedRange(specifier: string): boolean {
  // A range has neither, and semver is slow to say no to the thousands of `workspace:` refs.
  if (specifier.includes(':') || specifier.includes('/')) return false
  const range = semver.validRange(specifier)
  return range !== null && range !== '*' && !isSimpleVersionSpecifier(specifier)
}

/**
 * Re-apply the original specifier's prefix (^, ~, >=, =, v) to a new version. Only correct for
 * specifiers that pass isSimpleVersionSpecifier: the detector skips every other shape, so none
 * of them can be selected for an upgrade.
 */
export function applyVersionPrefix(originalSpecifier: string, targetVersion: string): string {
  const prefixMatch = originalSpecifier.match(/^([^\d]+)/)
  const prefix = prefixMatch ? prefixMatch[1] : ''
  return prefix + targetVersion
}

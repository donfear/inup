import * as semver from 'semver'
import { parseCurrentVersion } from '../../shared/versions'

/**
 * True unless an advisory's affected range leaves `version` out. Conservative: if one of the two
 * can't be parsed, the version counts as affected — `semver.satisfies` treats an invalid range as
 * "matches nothing", which would otherwise read as a false "fixed".
 */
export function isAffected(version: string, vulnerableVersions: string): boolean {
  const parsed = parseCurrentVersion(version)
  const range = affectedRange(vulnerableVersions)
  if (!parsed || !range) return true
  return range.test(parsed)
}

/** Each range is held against every version of its package, and reading it costs the most. */
const affectedRanges = new Map<string, semver.Range | null>()

function affectedRange(vulnerableVersions: string): semver.Range | null {
  let range = affectedRanges.get(vulnerableVersions)
  if (range === undefined) {
    try {
      range = new semver.Range(vulnerableVersions, { includePrerelease: true })
    } catch {
      range = null
    }
    affectedRanges.set(vulnerableVersions, range)
  }
  return range
}

/**
 * Only a newer version is an upgrade: newer than the declared one, `current`, and not older than the
 * installed one where that is known. `target` can be older when the release-age cooldown leaves
 * nothing newer on offer, and an older version is often not affected, but it is never the fix.
 */
export function isUpgrade(current: string, target: string, installed?: string): boolean {
  return isNewer(target, current) && !(installed && isNewer(installed, target))
}

/** True when upgrading from `current` to `target` escapes an advisory's affected range. */
export function upgradeClears(
  current: string,
  target: string,
  vulnerableVersions: string,
  installed?: string
): boolean {
  return isUpgrade(current, target, installed) && !isAffected(target, vulnerableVersions)
}

function isNewer(version: string, than: string): boolean {
  const [a, b] = [parseCurrentVersion(version), parseCurrentVersion(than)]
  return a !== null && b !== null && semver.gt(a, b)
}

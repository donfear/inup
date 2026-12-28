import * as semver from 'semver'
import { parseCurrentVersion } from '../../shared/versions'

/**
 * True when upgrading from `current` to `target` escapes an advisory's affected range. Conservative:
 * if a version or the advisory range can't be parsed, we do NOT claim a fix — `semver.satisfies`
 * treats an invalid range as "matches nothing", which would otherwise read as a false "fixed".
 *
 * Only a newer version is an upgrade. `target` can be older when the release-age cooldown leaves
 * nothing newer on offer, and an older version is often not affected.
 */
export function upgradeClears(
  current: string,
  target: string,
  vulnerableVersions: string
): boolean {
  const from = parseCurrentVersion(current)
  const to = parseCurrentVersion(target)
  if (!from || !to || !semver.gt(to, from)) return false
  // validRange rejects unparseable ranges above and `to` is a concrete version, so satisfies()
  // has valid inputs and never throws here.
  if (semver.validRange(vulnerableVersions) === null) return false
  return !semver.satisfies(to, vulnerableVersions, { includePrerelease: true })
}

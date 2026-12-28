import * as semver from 'semver'
import { parseCurrentVersion } from '../../shared/versions'

/**
 * True when upgrading to `target` escapes an advisory's affected range. Conservative: if either
 * the target or the advisory range can't be parsed, we do NOT claim a fix — `semver.satisfies`
 * treats an invalid range as "matches nothing", which would otherwise read as a false "fixed".
 * `target` is the declared specifier when nothing newer is in range, and keeps its prerelease tag:
 * `^1.0.0-beta.2` is not 1.0.0.
 */
export function upgradeClears(target: string, vulnerableVersions: string): boolean {
  const comparable = parseCurrentVersion(target)?.version
  if (!comparable) return false
  // validRange rejects unparseable ranges above and comparable is a concrete
  // version, so satisfies() has valid inputs and never throws here.
  if (semver.validRange(vulnerableVersions) === null) return false
  return !semver.satisfies(comparable, vulnerableVersions, { includePrerelease: true })
}

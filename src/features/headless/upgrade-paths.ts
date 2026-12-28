import * as semver from 'semver'
import type { PackageInfo } from '../../shared/types'
import { parseCurrentVersion } from '../../shared/versions'
import type { UpgradePath } from '../changelog'

/**
 * What to read up on, once per package: from the lowest version any manifest declares to the
 * newest one the upgrade can reach.
 */
export function upgradePaths(outdated: PackageInfo[]): UpgradePath[] {
  const paths = new Map<string, UpgradePath>()
  for (const pkg of outdated) {
    // A declared version that doesn't parse can't be compared, so it is never outdated.
    const { version: from } = parseCurrentVersion(pkg.currentVersion) as semver.SemVer
    const to = pkg.majorIgnored ? pkg.rangeVersion : pkg.latestVersion
    const versions = pkg.allVersions ?? []
    const path = paths.get(pkg.name)
    if (!path) {
      paths.set(pkg.name, { name: pkg.name, from, to, versions })
      continue
    }
    if (semver.lt(from, path.from)) path.from = from
    if (semver.gt(to, path.to)) path.to = to
    path.versions = [...new Set([...path.versions, ...versions])]
  }
  return [...paths.values()]
}

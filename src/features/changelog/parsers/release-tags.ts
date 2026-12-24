import type { GitHubRelease } from '../types'
import { normalizeReleaseTag } from './changelog-parser'

/**
 * Which release a tag is, as seen from one package: `own` when it names the package, false when it
 * is a plain version, and null when it isn't a version or names another package. A repo with
 * several packages tags them as `name@1.2.3`, `name-v1.2.3` or `name/v1.2.3`.
 */
function readTag(
  tag: string | undefined,
  packageName: string
): { version: string; own: boolean } | null {
  const version = normalizeReleaseTag(tag)
  if (!tag || !version) return null
  const label = tag
    .slice(0, tag.indexOf(version))
    .trim()
    .replace(/[-@/_.]?v?$/, '')
  if (/^(?:releases?)?$/i.test(label)) return { version, own: false }
  const unscoped = packageName.slice(packageName.lastIndexOf('/') + 1)
  return label === packageName || label === unscoped ? { version, own: true } : null
}

/**
 * The notes of each version of a package, from its repo's releases (newest first). In a repo that
 * tags this package by name, a plain `v2.0.0` is another package's release and is left out.
 */
export function notesByVersion(
  releases: GitHubRelease[],
  packageName: string
): Map<string, string> {
  const own = new Map<string, string>()
  const plain = new Map<string, string>()
  for (const release of releases) {
    const body = release.body?.trim()
    const tag = readTag(release.tag_name, packageName)
    if (release.draft || !body || !tag) continue
    const notes = tag.own ? own : plain
    if (!notes.has(tag.version)) notes.set(tag.version, body)
  }
  return own.size > 0 ? own : plain
}

/**
 * The tags a version may have been released under, likeliest first. `directory` is the package's
 * place in its repo: set, the repo holds several, and a plain `v1.2.3` may be another one's.
 */
export function releaseTagsFor(packageName: string, version: string, directory?: string): string[] {
  const plain = [`v${version}`, version]
  return directory ? [`${packageName}@${version}`, ...plain] : plain
}

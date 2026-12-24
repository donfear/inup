import * as semver from 'semver'

export function normalizeReleaseTag(tagName?: string): string | null {
  if (!tagName) return null

  const cleanedTag = semver.clean(tagName)
  if (cleanedTag) return cleanedTag

  const semverMatch = tagName.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z-.]+)?(?:\+[0-9A-Za-z-.]+)?/)
  if (!semverMatch) return null

  return semver.clean(semverMatch[0])
}

// A `#`–`###` heading that opens with a version, bare, `v`-prefixed or in Keep a
// Changelog brackets: `## 1.2.3`, `## [1.2.3] - 2024-01-01`, `# [1.3.0](compare-link)`, or
// `## <small>[1.3.1](compare-link)</small>`, as Vite sets its patch releases.
const RELEASE_HEADING_PREFIX = '(#{1,3})[ \\t]+(?:<small>)?\\[?v?'

export function extractVersionSection(
  changelog: string,
  version: string,
  maxLines = 100
): string | null {
  const headingOf = (text: string) =>
    // The version has to end there, so 1.2.3 never picks up 1.2.30 or 1.2.3-beta.1.
    new RegExp(
      `^${RELEASE_HEADING_PREFIX}${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s\\])]|$)[^\\n]*\\n`,
      'm'
    ).exec(changelog)

  // Some projects head the notes of 9.0.0 with `## 9.0`.
  const short = /^(\d+\.\d+)\.0$/.exec(version)?.[1]
  const full = headingOf(version)
  const match = full ?? (short ? headingOf(short) : null)
  if (!match) return null

  // The section ends at the next release heading, or at any `#`/`##` heading at or above
  // its own level. `###` headings only end it when they name a version: conventional-changelog
  // writes `### Bug Fixes` under `# [1.3.0]`, and `### [1.0.1]` patch releases hold their
  // own `### Bug Fixes`.
  const level = Math.min(match[1].length, 2)
  const startIndex = match.index + match[0].length
  const nextSectionMatch = new RegExp(
    `^(?:#{1,${level}}[ \\t]|${RELEASE_HEADING_PREFIX}\\d+\\.\\d+${full ? '\\.\\d+' : ''})`,
    'm'
  ).exec(changelog.slice(startIndex))
  const endIndex = nextSectionMatch ? startIndex + nextSectionMatch.index : changelog.length

  const section = changelog.slice(startIndex, endIndex).trim()
  if (section.length === 0) return null

  const lines = section.split('\n')
  if (lines.length > maxLines) {
    return `${lines.slice(0, maxLines).join('\n')}\n...`
  }

  return section
}

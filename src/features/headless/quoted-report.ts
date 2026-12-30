import { relative } from 'node:path'
import { codeSpan, visibleText } from '../../shared/untrusted-text'
import { cleanRange } from '../../shared/versions'

const QUOTE_CHARS = 200
/** Room for a deep path. The longest package name has 214 characters. */
const NAME_CHARS = 1000
const RANGE_CHARS = 1000
const URL_CHARS = 300

/**
 * One word that Markdown leaves alone wherever it stands: a name, a version, a path. Everything else
 * goes into code quotes. Not here although they look harmless: `1.` starts a list, `/__tests__/` is
 * bold, and GitHub makes links of www.example.com and next@16.3.5.
 */
const PLAIN_WORD =
  /^(?!www\.|.*(?:\p{DI}|[./+-]_))(?:@|\.{1,2}\/)?[\p{L}\p{N}.](?:[\p{L}\p{M}\p{N}_./+-]*[\p{L}\p{M}\p{N}_/+-])?$/iu

const HIDDEN = /[\p{C}\p{DI}]|(?! )\p{Z}/gu

const shorten = (text: string, limit: number) =>
  // Never through the middle of a character that takes two places.
  text.length > limit ? `${text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/, '')}…` : text

/** Only what semver can read: nothing a person wrote passes for that. `<x >=1` does, and is a tag. */
function range(text: string): string | undefined {
  const line = text.length <= RANGE_CHARS ? cleanRange(text) : undefined
  return line !== undefined && /<[a-z]/i.test(line) ? undefined : line
}

/** What somebody wrote, as one line of what a person would see of it. */
function words(text: string): string {
  const line = shorten(visibleText(text).replace(/\s+/g, ' ').trim(), QUOTE_CHARS)
  if (line === '') return '(nothing visible)'
  return PLAIN_WORD.test(line) || range(line) !== undefined ? line : codeSpan(line)
}

/**
 * A name or a path stands for one thing, so what a person would not see is shown instead of dropped:
 * a name with a zero-width space in it is another package.
 */
function identity(text: string): string {
  const shown = shorten(
    text.replace(HIDDEN, (hidden) => `\\u{${hidden.codePointAt(0)?.toString(16)}}`),
    NAME_CHARS
  )
  return PLAIN_WORD.test(shown) ? shown : codeSpan(shown)
}

/** An address is there to be a link, so it has to be nothing else. */
function address(url: string): string | undefined {
  return url.length <= URL_CHARS && /^https?:\/\/[\w.~:/?#@!$&*+,;=%-]+$/i.test(url)
    ? url
    : undefined
}

const command = (text: string) => codeSpan(visibleText(text).replace(/\s+/g, ' ').trim())

/** The fields that hold something else than words. A field that is not here is quoted as words. */
const FIELDS: Record<string, (text: string, root: string) => string | undefined> = {
  name: identity,
  only: identity,
  packages: identity,
  // A sentence of inup's own around names of files and variables: all of it stays as it is.
  configIssue: identity,
  // An address, or such a sentence where a variable gave the address.
  registry: identity,
  ignored: identity,
  catalog: identity,
  heldByPatch: identity,
  packageJsonPath: (path, root) => identity(relative(root, path).replaceAll('\\', '/')),
  // Of a folder, which may be the one inup runs in.
  path: (path, root) => identity(relative(root, path).replaceAll('\\', '/') || '.'),
  enginesNode: range,
  // Empty means every version to semver, so nothing passes for a fix of an unreadable range.
  vulnerableVersions: (text) => range(text) ?? '',
  url: address,
  verify: command,
  revertedByVerify: command,
  // The only text with more than one line. It goes into a fence longer than any it has.
  notes: visibleText,
}

/**
 * The same value with every text in it ready to stand in a line of Markdown. Most of a report was
 * written by strangers (package authors, registries, advisories, the repository's own files), and an
 * agent acts on what it reads: none of it may add a line, a heading, a link or a fence. All of the
 * report goes through here before any of it is printed, fields that don't exist yet included.
 */
export function quoted<T>(value: T, root: string, field = ''): T {
  if (typeof value === 'string') {
    return (Object.hasOwn(FIELDS, field) ? FIELDS[field](value, root) : words(value)) as T
  }
  if (Array.isArray(value)) return value.map((item) => quoted(item, root, field)) as T
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, quoted(item, root, key)])
  ) as T
}

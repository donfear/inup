import { lstatSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { findUp } from '../fs/find-up'
import { POOL_CONNECTIONS } from './constants'
import { PACKAGE_NAME } from './package-meta'
import { isValidConcurrency, isValidMinimumReleaseAge } from './validation'

/**
 * Project-level configuration, loaded from the nearest config file (see CONFIG_FILES).
 */
export interface InupProjectConfig {
  /**
   * Packages to ignore during upgrade checks.
   * Supports exact names and glob patterns (e.g., "@babel/*", "eslint-*")
   */
  ignore?: string[]

  /**
   * Check only these packages, as if every run named them: `inup react` on the command line.
   * Same pattern syntax as `ignore`. Packages named on the command line replace this list.
   */
  only?: string[]

  /**
   * Packages whose major updates are suppressed. Minor/patch updates still
   * show; a package whose only available update is a new major is treated as
   * up to date. Same pattern syntax as `ignore`.
   */
  ignoreMajor?: string[]

  /**
   * Exclude directory patterns (regex patterns)
   */
  exclude?: string[]

  /**
   * Directory names to scan even though they are in the default skip list
   * (node_modules, dist, build, coverage, out, lib, es, esm, cjs).
   * Use this when a real package lives under e.g. "lib/".
   */
  scanDirs?: string[]

  /**
   * Release-age cooldown in MINUTES (matching pnpm's setting of the same name): versions
   * published more recently than this are not offered as upgrade targets. A supply-chain
   * guard against freshly compromised releases. Absent, the package manager's own setting
   * applies (see release-age-config.ts); 0 disables the policy.
   * Example: 10080 = 7 days.
   */
  minimumReleaseAge?: number

  /**
   * Packages exempt from `minimumReleaseAge`. Supports exact names and the same glob
   * patterns as `ignore` (e.g. "@myco/*") — typically your own first-party packages,
   * which you want immediately. "name@1.2.3 || 1.2.4" exempts only those versions.
   */
  minimumReleaseAgeExclude?: string[]

  /**
   * Show vulnerability badges for peerDependencies in the package list.
   * Defaults to false so peer dependency risk stays hidden unless explicitly enabled.
   */
  showPeerDependencyVulnerabilities?: boolean

  /**
   * Show vulnerability badges for optionalDependencies in the package list.
   * Defaults to false so optional dependency risk stays hidden unless explicitly enabled.
   */
  showOptionalDependencyVulnerabilities?: boolean

  /**
   * Pin registry-fetch parallelism for this project (integer 1..24) and disable
   * adaptive ramping. Escape hatch for known-slow networks; the --concurrency
   * flag overrides this.
   */
  concurrency?: number

  /**
   * Use the native (Rust) registry core for this project. On by default (the
   * prebuilt addon for this platform is installed together with inup); set false
   * to turn it off. The --native / --no-native flags override this.
   */
  native?: boolean

  /**
   * A command the upgrades must keep passing, usually the tests ("npm test"). After the picker
   * or --apply upgrades, inup runs it and reverts each upgrade it fails with. --verify overrides
   * it and --no-verify skips it.
   */
  verify?: string
}

/**
 * Config file names, in lookup order. The documented ones are inup.config.jsonc and
 * inup.config.json; the .inuprc names are what `--init` used to write, still read so
 * no existing project breaks, just no longer documented.
 */
export const CONFIG_FILES = [
  `${PACKAGE_NAME}.config.jsonc`,
  `.${PACKAGE_NAME}rc`,
  `.${PACKAGE_NAME}rc.json`,
  `${PACKAGE_NAME}.config.json`,
] as const

/**
 * Load project configuration from the nearest config file, searching the specified
 * directory and then each parent up to the root.
 * Throws when the nearest config file can't be read or parsed.
 */
export function loadProjectConfig(cwd: string): InupProjectConfig {
  return findUp(cwd, loadConfigIn) ?? {}
}

/** The directory `loadProjectConfig` reads the config of, or undefined when there is none. */
export function findProjectConfigDir(cwd: string): string | undefined {
  return findUp(cwd, (dir) => (findConfigFilesIn(dir).length > 0 ? dir : undefined))
}

/**
 * Every config file in `dir` (not its parents), in lookup order. Checked name by name
 * rather than by listing the directory, so it behaves the same on case-sensitive and
 * case-insensitive filesystems.
 */
export function findConfigFilesIn(dir: string): string[] {
  return CONFIG_FILES.map((name) => join(dir, name)).filter(configEntryExists)
}

/** The first config file in `dir`, normalized; undefined to keep searching upward. */
function loadConfigIn(dir: string): InupProjectConfig | undefined {
  const [configPath, ...shadowed] = findConfigFilesIn(dir)
  if (configPath === undefined) return undefined
  if (shadowed.length > 0) {
    // Only one is read, so an edit to any of the others silently does nothing.
    const others = shadowed.map((path) => basename(path)).join(', ')
    console.warn(
      `Warning: ${dir} has several config files; using ${basename(configPath)}. Delete ${others} to silence this.`
    )
  }
  return normalizeConfig(parseConfigFile(configPath), configPath)
}

/**
 * Whether anything sits at `path`, judged by lstat rather than existsSync: a dangling
 * symlink counts as present, so it fails loudly when read instead of handing the lookup
 * to a sibling or parent config. Any lstat error (missing, or an ancestor we may not
 * search) means absent, exactly as existsSync treated it.
 */
function configEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * Read and parse one config file. A file that exists but can't be used is an
 * error, never a reason to keep searching: falling through to a sibling or
 * parent config would silently drop whatever this one sets — a cooldown, say.
 */
function parseConfigFile(configPath: string): InupProjectConfig {
  let config: unknown
  try {
    const json = stripTrailingCommas(
      stripJsonComments(blankByteOrderMark(readFileSync(configPath, 'utf-8')))
    )
    if (json.trim() === '') {
      // Present but empty (`touch inup.config.json`, or every line commented out). Not an
      // error, but not silent either: a write that died halfway leaves an empty file too,
      // and it may have been the file turning the cooldown on.
      console.warn(`Warning: ${configPath} is empty; using defaults`)
      return {}
    }
    config = JSON.parse(json)
  } catch (error) {
    throw new Error(`Invalid config file ${configPath}: ${(error as Error).message}`)
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    throw new Error(`Invalid config file ${configPath}: expected a JSON object`)
  }
  return config
}

/**
 * Blank a leading UTF-8 byte order mark, which Windows editors such as Notepad write and
 * JSON.parse rejects. Blanked rather than deleted, like comments, so error positions
 * still line up with the file.
 */
function blankByteOrderMark(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? ` ${content.slice(1)}` : content
}

/**
 * Remove line comments (slash-slash) and block comments (slash-star) so config files can
 * be self-documenting (the `--init` template relies on this). String-aware: a
 * `//` inside a JSON string (e.g. a URL) is left untouched. Comment characters
 * are replaced rather than deleted so JSON.parse error positions still line up
 * with the file.
 */
export function stripJsonComments(content: string): string {
  let result = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false

  for (let i = 0; i < content.length; i++) {
    const char = content[i]
    const next = content[i + 1]

    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false
        result += char
      } else {
        result += ' '
      }
      continue
    }

    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false
        result += '  '
        i++
      } else {
        result += char === '\n' ? char : ' '
      }
      continue
    }

    if (inString) {
      if (char === '\\') {
        result += char + (next ?? '')
        i++
        continue
      }
      if (char === '"') inString = false
      result += char
      continue
    }

    if (char === '"') {
      inString = true
      result += char
      continue
    }

    if (char === '/' && next === '/') {
      inLineComment = true
      result += '  '
      i++
      continue
    }

    if (char === '/' && next === '*') {
      inBlockComment = true
      result += '  '
      i++
      continue
    }

    result += char
  }

  return result
}

/**
 * Blank out trailing commas (a comma whose next non-whitespace character closes
 * an object or array), so any commented-out field in the `--init` template can
 * be enabled by deleting its `//`, whatever comes after it. Run after
 * stripJsonComments, when comments are already whitespace. String-aware, and
 * blanks rather than deletes so error positions still match the file.
 */
export function stripTrailingCommas(content: string): string {
  const closesNext = /\s*[}\]]/y
  let result = ''
  let inString = false

  for (let i = 0; i < content.length; i++) {
    const char = content[i]

    if (inString) {
      if (char === '\\') {
        result += content.slice(i, i + 2)
        i++
        continue
      }
      if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
    } else if (char === ',') {
      closesNext.lastIndex = i + 1
      if (closesNext.test(content)) {
        result += ' '
        continue
      }
    }

    result += char
  }

  return result
}

/** List-valued fields: only the strings in an array are kept, and a warning names the rest. */
const STRING_LIST_KEYS = [
  'ignore',
  'only',
  'ignoreMajor',
  'exclude',
  'scanDirs',
  'minimumReleaseAgeExclude',
] as const

const BOOLEAN_KEYS = [
  'showPeerDependencyVulnerabilities',
  'showOptionalDependencyVulnerabilities',
  'native',
] as const

/** Every field the loader reads. A Record, so a field added to the interface can't be missed. */
export const KNOWN_KEYS: Record<keyof InupProjectConfig, true> = {
  ignore: true,
  only: true,
  ignoreMajor: true,
  exclude: true,
  scanDirs: true,
  minimumReleaseAge: true,
  minimumReleaseAgeExclude: true,
  showPeerDependencyVulnerabilities: true,
  showOptionalDependencyVulnerabilities: true,
  concurrency: true,
  native: true,
  verify: true,
}

/**
 * Keys that are allowed but mean nothing to inup. `$schema` points editors at the JSON
 * schema for this file (config-schema.json) so they can autocomplete and check it.
 */
export const IGNORED_KEYS: readonly string[] = ['$schema']

/** The known key `key` is most likely a typo of (at most two edits apart), if any. */
function suggestKey(key: string): string | undefined {
  // Ignore case and separators, so "minimum-release-age" still finds its match.
  const simplify = (name: string) => name.toLowerCase().replace(/[-_]/g, '')
  let best: string | undefined
  let bestDistance = 3
  for (const known of [...Object.keys(KNOWN_KEYS), ...IGNORED_KEYS]) {
    const distance = editDistance(simplify(key), simplify(known))
    if (distance < bestDistance) {
      best = known
      bestDistance = distance
    }
  }
  return best
}

/** Levenshtein distance: the fewest single-character edits turning `a` into `b`. */
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution)
    }
    previous = current
  }
  return previous[b.length]
}

/**
 * Normalize and validate the config
 */
function normalizeConfig(config: InupProjectConfig, configPath: string): InupProjectConfig {
  const normalized: InupProjectConfig = {}

  // Unknown keys are ignored but never silently: a typo like "minimumReleaseAg"
  // would otherwise read as "no cooldown configured".
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(KNOWN_KEYS, key) && !IGNORED_KEYS.includes(key)) {
      const suggestion = suggestKey(key)
      const hint = suggestion ? ` (did you mean "${suggestion}"?)` : ''
      console.warn(`Warning: ignoring unknown key "${key}" in ${configPath}${hint}`)
    }
  }

  for (const key of STRING_LIST_KEYS) {
    const value = config[key]
    // Never silently: without its `ignore` list, --apply would upgrade what the user holds back.
    if (Array.isArray(value)) {
      normalized[key] = value.filter((item) => typeof item === 'string')
      const others = value.filter((item) => typeof item !== 'string')
      if (others.length > 0) {
        const got = others.map((item) => JSON.stringify(item)).join(', ')
        console.warn(
          `Warning: ignoring invalid entries of "${key}" in project config (expected strings such as "react", got ${got})`
        )
      }
    } else if (value !== undefined) {
      console.warn(
        `Warning: ignoring invalid "${key}" in project config (expected a list such as ["react"], got ${JSON.stringify(value)})`
      )
    }
  }

  // Never drop this one silently either: a cooldown is a security control, and
  // ignoring a typo'd value would quietly leave the user unprotected.
  if (config.minimumReleaseAge !== undefined) {
    if (isValidMinimumReleaseAge(config.minimumReleaseAge)) {
      normalized.minimumReleaseAge = config.minimumReleaseAge
    } else {
      console.warn(
        `Warning: ignoring invalid "minimumReleaseAge" in project config (expected a non-negative integer number of minutes, got ${JSON.stringify(config.minimumReleaseAge)})`
      )
    }
  }

  for (const key of BOOLEAN_KEYS) {
    const value = config[key]
    if (typeof value === 'boolean') {
      normalized[key] = value
    } else if (value !== undefined) {
      console.warn(
        `Warning: ignoring invalid "${key}" in project config (expected true or false, got ${JSON.stringify(value)})`
      )
    }
  }

  if (config.verify !== undefined) {
    if (typeof config.verify === 'string' && config.verify.trim() !== '') {
      normalized.verify = config.verify
    } else {
      // A check the user asked for, so never dropped silently: upgrades would go in unchecked.
      console.warn(
        `Warning: ignoring invalid "verify" in project config (expected a command such as "npm test", got ${JSON.stringify(config.verify)})`
      )
    }
  }

  if (config.concurrency !== undefined) {
    if (isValidConcurrency(config.concurrency)) {
      normalized.concurrency = config.concurrency
    } else {
      // Never drop this one silently: the user set it to protect a slow or
      // metered link, and ignoring it would let the run adapt up to the pool
      // ceiling — the exact opposite of their intent.
      console.warn(
        `Warning: ignoring invalid "concurrency" in project config (expected an integer 1..${POOL_CONNECTIONS}, got ${JSON.stringify(config.concurrency)})`
      )
    }
  }

  return normalized
}

/**
 * Check if a package name matches any of the ignore patterns
 * Supports exact matches and glob patterns (* and ?)
 */
export function isPackageIgnored(packageName: string, ignorePatterns: string[]): boolean {
  for (const pattern of ignorePatterns) {
    if (matchesPattern(packageName, pattern)) {
      return true
    }
  }
  return false
}

/**
 * Match a package name against a pattern
 * Supports:
 * - Exact match: "lodash"
 * - Wildcard: "*" matches any sequence of characters
 * - Single char wildcard: "?" matches single character
 * - Scoped packages: "@babel/*" matches all @babel packages
 */
function matchesPattern(name: string, pattern: string): boolean {
  // Exact match
  if (pattern === name) {
    return true
  }

  // Convert glob pattern to regex
  const regexPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&') // Escape special regex chars except * and ?
    .replace(/\*/g, '.*') // * matches any sequence
    .replace(/\?/g, '.') // ? matches single char

  const regex = new RegExp(`^${regexPattern}$`)
  return regex.test(name)
}

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import chalk from 'chalk'
import semver from 'semver'
import { isValidMinimumReleaseAge } from './config'
import { findUp } from './fs/find-up'
import { PackageManagerDetector } from './package-manager'
import { loadYaml, PNPM_WORKSPACE_FILE } from './pnpm-catalogs'
import type { InstallReleaseAge, PackageManager } from './types'
import { findDeclaringWorkspace } from './workspace'

/**
 * The release-age cooldown a project already asks its package manager for. `minutes` is rounded up,
 * whatever unit the package manager uses.
 */
export interface PackageManagerReleaseAge extends InstallReleaseAge {
  /** The file the age is set in, as shown to the user. */
  source: string
}

/** The two raw values in one config file; undefined when the file doesn't set them. */
interface RawSettings {
  age?: unknown
  exclude?: string[]
}

interface ConfigFile extends RawSettings {
  path: string
  /** As shown to the user. */
  source: string
}

interface Reader {
  /** The settings' names, as the package manager spells them. */
  key: string
  excludeKey: string
  file: string
  /** The user-level file in the home directory, when the package manager has one. */
  homeFile?: string
  parse(content: string): RawSettings
  /** The age in minutes; NaN when the value is not one the package manager accepts. */
  toMinutes(age: unknown): number
  expected: string
  /**
   * False for an entry that inup would read wider than the package manager does. inup then holds a
   * release a little too eagerly rather than offering one the install would refuse.
   */
  exempts?(entry: string): boolean
  /** Entries can name versions: `react@19.0.1`. */
  takesVersions: boolean
  /** The lists of all files count, instead of the nearest file's only. */
  addsUpLists?: boolean
  /** Reads the nearest file only, whatever it sets. */
  nearestFileOnly?: boolean
}

const DAY = 24 * 60
const YARN_UNITS: Record<string, number> = {
  ms: 1 / 60_000,
  s: 1 / 60,
  m: 1,
  h: 60,
  d: DAY,
  w: 7 * DAY,
}
/** `7d`, `7 days`, `1.5 hours`: the first letter tells the unit. */
const BUN_DURATION =
  /^(\d+\.?\d*|\.\d+) *(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?)$/

const READERS: Record<PackageManager, Reader> = {
  pnpm: {
    key: 'minimumReleaseAge',
    excludeKey: 'minimumReleaseAgeExclude',
    file: PNPM_WORKSPACE_FILE,
    parse: (content) => {
      const { minimumReleaseAge: age, minimumReleaseAgeExclude } = parseYaml(content)
      return { age, exclude: strings(minimumReleaseAgeExclude) }
    },
    toMinutes: (age) => (typeof age === 'number' ? age : numeric(expandEnv(age))),
    expected: 'a number of minutes',
    takesVersions: true,
    nearestFileOnly: true,
  },
  yarn: {
    key: 'npmMinimalAgeGate',
    excludeKey: 'npmPreapprovedPackages',
    file: '.yarnrc.yml',
    homeFile: '.yarnrc.yml',
    parse: (content) => {
      const { npmMinimalAgeGate: age, npmPreapprovedPackages: list } = parseYaml(content)
      return {
        age,
        exclude: strings(typeof list === 'string' ? [list] : list)?.map((entry) =>
          expandEnv(entry)
        ),
      }
    },
    // A bare number is minutes; otherwise "3d", "12h", …
    toMinutes: (age) => {
      const match = /^(\d*\.?\d+)(ms|s|m|h|d|w)?$/.exec(expandEnv(age))
      return match ? Number(match[1]) * YARN_UNITS[match[2] ?? 'm'] : Number.NaN
    },
    expected: 'minutes or a duration such as 3d',
    exempts: staysInScope,
    takesVersions: true,
    addsUpLists: true,
  },
  npm: {
    key: 'min-release-age',
    excludeKey: 'min-release-age-exclude',
    file: '.npmrc',
    homeFile: '.npmrc',
    parse: parseNpmrc,
    toMinutes: (age) => numeric(expandEnv(age, false)) * DAY,
    expected: 'a number of days',
    // `react@19.0.1` matches nothing in npm, not even react.
    exempts: (entry) => entry.lastIndexOf('@') <= 0 && staysInScope(entry),
    takesVersions: false,
  },
  bun: {
    key: 'minimumReleaseAge',
    excludeKey: 'minimumReleaseAgeExcludes',
    file: 'bunfig.toml',
    homeFile: '.bunfig.toml',
    parse: parseBunfig,
    toMinutes: (age) => {
      if (typeof age === 'number') return age / 60
      const match = BUN_DURATION.exec(String(age))
      return match ? Number(match[1]) * YARN_UNITS[match[2][0]] : numeric(String(age)) / 60
    },
    expected: 'a number of seconds or a duration such as "3d"',
    // Whole names, and whole versions: no globs, no ranges.
    exempts: (entry) => {
      const at = entry.lastIndexOf('@')
      const versions = at > 0 ? entry.slice(at + 1).split('||') : []
      return !/[*?]/.test(entry) && versions.every((version) => semver.valid(version) !== null)
    },
    takesVersions: true,
  },
}

/**
 * The cooldown `pm` is configured with for the project at `startDir`: from the config files up to
 * the repository root, nearest first, then the user's own. `startDir` null reads the user's only,
 * which is what applies to global packages. Null when nothing sets one.
 *
 * As in the package managers, the age and the exempt packages may be in different files: each
 * comes from the nearest one that has it, except that Yarn adds up the lists of them all.
 *
 * Only an explicit setting counts, not a default a newer package manager version has built in.
 * A value the package manager couldn't use is warned about, never dropped in silence: the run
 * would look exactly like one with no cooldown configured.
 */
export function readPackageManagerReleaseAge(
  pm: PackageManager,
  startDir: string | null
): PackageManagerReleaseAge | null {
  return readReleaseAge(READERS[pm], startDir && installDir(startDir), { warn: printWarning })
}

/** The first version of Yarn that holds back what is younger than a day unless told otherwise. */
const YARN_WITH_BUILT_IN_DAY = '4.15.0'

/**
 * The cooldown `pm` will hold the install to when the one in effect for inup is set elsewhere.
 * Without a warning about values it couldn't use: setting inup's own is the way out of those.
 *
 * Unlike above, this counts Yarn's built-in day where `packageManager` names a version that has it:
 * it refuses the install. pnpm's gives way when only a younger version matches the range.
 */
export function readInstallReleaseAge(
  pm: PackageManager,
  startDir: string | null
): InstallReleaseAge | null {
  const dir = startDir && installDir(startDir)
  const version = pm === 'yarn' && dir && PackageManagerDetector.declaredVersion(dir, pm)
  const hasBuiltInDay =
    version && semver.valid(version) !== null && semver.gte(version, YARN_WITH_BUILT_IN_DAY)
  return readReleaseAge(READERS[pm], dir, { warn: () => {}, builtIn: hasBuiltInDay ? DAY : null })
}

/**
 * Where the install runs: in a member of a workspace at its root, where the package manager doesn't
 * look at the member's own config.
 */
function installDir(dir: string): string {
  try {
    return findDeclaringWorkspace(dir)?.root ?? dir
  } catch {
    return dir // The file that would tell can't be read; whoever needs what it says reports that.
  }
}

type Warn = (message: string) => void

function readReleaseAge(
  reader: Reader,
  startDir: string | null,
  { warn, builtIn = null }: { warn: Warn; builtIn?: number | null }
): PackageManagerReleaseAge | null {
  const files = configFiles(reader, startDir, warn)
  const lists = files.flatMap(({ exclude, source }) => (exclude ? [{ exclude, source }] : []))
  const inForce = reader.addsUpLists ? lists : lists.slice(0, 1)
  const withLists = (minutes: number, source: string): PackageManagerReleaseAge => ({
    minutes,
    exclude: inForce
      .flatMap((list) => list.exclude)
      .filter((entry) => reader.exempts?.(entry) ?? true),
    source,
    excludeSetting: {
      key: reader.excludeKey,
      file: inForce[0]?.source ?? source,
      takesVersions: reader.takesVersions,
    },
  })

  for (const { age, path, source } of files) {
    if (age === undefined) continue
    // Up, not down: a rounded window may hold a version a moment longer, never let one through early.
    const minutes = Math.ceil(reader.toMinutes(age))
    if (!isValidMinimumReleaseAge(minutes)) {
      warn(
        `ignoring ${reader.key} in ${path} (expected ${reader.expected}, got ${JSON.stringify(age)})`
      )
      continue
    }
    return withLists(minutes, source)
  }
  return builtIn === null ? null : withLists(builtIn, reader.file)
}

/** The files that mention either setting, the one that counts first. */
function configFiles(reader: Reader, startDir: string | null, warn: Warn): ConfigFile[] {
  const files: ConfigFile[] = []
  const add = (path: string, source: string) => {
    const settings = readFrom(reader, path, warn)
    if (settings) files.push({ ...settings, path, source })
  }
  if (startDir !== null) {
    findUp(startDir, (dir) => {
      // Read below, under the name that says it is the user's own.
      if (reader.file === reader.homeFile && dir === homedir()) return true
      const path = join(dir, reader.file)
      add(path, reader.file)
      const last = existsSync(join(dir, '.git')) || (reader.nearestFileOnly && existsSync(path))
      return last || undefined
    })
  }
  if (reader.homeFile) add(join(homedir(), reader.homeFile), `~/${reader.homeFile}`)
  return files
}

/** What one file sets; undefined when it is missing, silent about both settings, or unreadable. */
function readFrom(reader: Reader, path: string, warn: Warn): RawSettings | undefined {
  if (!existsSync(path)) return undefined
  try {
    const content = readFileSync(path, 'utf-8')
    // Most files mention neither: skip parsing them, and any syntax error that isn't ours to report.
    if (!content.includes(reader.key) && !content.includes(reader.excludeKey)) return undefined
    return reader.parse(content)
  } catch (error) {
    warn(`could not read ${reader.key} from ${path}: ${(error as Error).message}`)
    return undefined
  }
}

/** stderr keeps `--json` stdout a pure document. */
function printWarning(message: string): void {
  console.error(chalk.yellow(`Warning: ${message}`))
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : undefined
}

/** `Number`, except that nothing is not 0: that would turn the cooldown off. */
function numeric(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text)
}

/**
 * `${AGE}`, and with `fallbacks` (pnpm, Yarn) also `${AGE-7}` and `${AGE:-7}`. A variable that is
 * not set stays as written, which no setting accepts.
 */
function expandEnv(value: unknown, fallbacks = true): string {
  return String(value).replace(
    /\$\{(\w+)(?:(:?-)([^}]*))?\}/g,
    (whole, name: string, operator: string | undefined, fallback: string) => {
      const found = process.env[name]
      if (!operator) return found ?? whole
      if (!fallbacks) return whole
      return (operator === ':-' ? found || undefined : found) ?? fallback
    }
  )
}

/**
 * npm and Yarn globs stop at a slash, so `*-config` never matches `@scope/x-config`, nor `@my*`
 * `@myorg/x`; inup's (and pnpm's) do. False for those patterns.
 */
function staysInScope(entry: string): boolean {
  return !/^([*?]|@[^/]*[*?][^/]*$)/.test(entry)
}

function parseYaml(content: string): Record<string, unknown> {
  return (loadYaml().parse(content) as Record<string, unknown> | null) ?? {}
}

/** `key=value` lines. `key[]=value` adds to a list, and each value may be several, `a,b`. */
function parseNpmrc(content: string): RawSettings {
  let age: string | undefined
  let exclude: string[] | undefined
  let isList = false
  for (const line of content.split(/\r?\n/)) {
    // npm reads no setting below a `[section]`.
    if (/^\s*\[.*\]\s*$/.test(line)) break
    const match = /^\s*([\w-]+)(\[\])?\s*(?:=\s*(.*?)\s*)?$/.exec(line)
    if (!match) continue
    const [, key, brackets, raw = 'true'] = match
    const quoted = /^(["'])(.*)\1$/.exec(raw)
    const value = quoted ? quoted[2] : raw.replace(/[;#].*$/, '').trim()
    if (key === 'min-release-age') age = value
    else if (key === 'min-release-age-exclude') {
      const names = expandEnv(value, false)
        .split(',')
        .map((name) => name.trim())
      isList ||= brackets !== undefined
      exclude = [...((isList && exclude) || []), ...names.filter(Boolean)]
    }
  }
  return { age, exclude }
}

/**
 * The two `[install]` settings of a bunfig.toml. Not a TOML parser: it knows tables, comments,
 * strings, numbers and string arrays, which is all these two keys can be written with.
 */
function parseBunfig(content: string): RawSettings {
  // Drop comments, but not a `#` inside a string.
  const text = content.replace(
    /("(?:[^"\\\n]|\\.)*"|'[^'\n]*')|#.*/g,
    (_match, string) => string ?? ''
  )
  // [top level, table name, body, table name, body, …]
  const [top, ...tables] = text.split(/^[ \t]*\[([^[\]"']+)\][ \t]*\r?$/m)
  let install = ''
  for (let i = 0; i < tables.length; i += 2) {
    if (tables[i].trim() === 'install') install = tables[i + 1]
  }
  const find = (key: string, value: string): string | undefined => {
    const setting = (name: string) => new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*${value}`, 'm')
    return (setting(key).exec(install) ?? setting(`install\\.${key}`).exec(top))?.[1]
  }

  const age = find('minimumReleaseAge', '(.*)')?.trim() ?? ''
  const quoted = /^(["'])(.*)\1$/.exec(age)
  const number = numeric(age.replaceAll('_', ''))
  const names = find('minimumReleaseAgeExcludes', '\\[([^\\]]*)\\]') ?? ''
  const exclude = [...names.matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2])
  return {
    age: quoted ? quoted[2] : Number.isNaN(number) ? age || undefined : number,
    // Bun takes an empty list for none, and goes on to the one in the home directory.
    exclude: exclude.length > 0 ? exclude : undefined,
  }
}

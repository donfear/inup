import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import chalk from 'chalk'
import { isValidMinimumReleaseAge } from './config'
import { findUp } from './fs/find-up'
import { loadYaml, PNPM_WORKSPACE_FILE } from './pnpm-catalogs'
import type { PackageManager } from './types'

/** The release-age cooldown a project already asks its package manager for. */
export interface PackageManagerReleaseAge {
  /** Rounded up to whole minutes, whatever unit the package manager uses. */
  minutes: number
  /** Exempt packages: names or globs, each optionally with versions (`webpack@4.47.0 || 5.102.1`). */
  exclude: string[]
  /** The file it is set in, as shown to the user. */
  source: string
}

/** The two raw values in one config file; `age` is undefined when the file doesn't set it. */
interface RawSettings {
  age?: unknown
  exclude?: unknown
}

interface Reader {
  /** Setting name, as the package manager spells it. */
  key: string
  file: string
  /** The user-level file in the home directory, when the package manager has one. */
  homeFile?: string
  parse(content: string): RawSettings
  /** The age in minutes; NaN when the value is not one the package manager accepts. */
  toMinutes(age: unknown): number
  expected: string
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

const READERS: Record<PackageManager, Reader> = {
  pnpm: {
    key: 'minimumReleaseAge',
    file: PNPM_WORKSPACE_FILE,
    parse: (content) => {
      const config = parseYaml(content)
      return { age: config.minimumReleaseAge, exclude: config.minimumReleaseAgeExclude }
    },
    toMinutes: (age) => (typeof age === 'number' ? age : Number.NaN),
    expected: 'a number of minutes',
  },
  yarn: {
    key: 'npmMinimalAgeGate',
    file: '.yarnrc.yml',
    homeFile: '.yarnrc.yml',
    parse: (content) => {
      const config = parseYaml(content)
      return { age: config.npmMinimalAgeGate, exclude: unscopedSafe(config.npmPreapprovedPackages) }
    },
    // A bare number is minutes; otherwise "3d", "12h", …
    toMinutes: (age) => {
      const match = /^(\d*\.?\d+)(ms|s|m|h|d|w)?$/.exec(String(age))
      return match ? Number(match[1]) * YARN_UNITS[match[2] ?? 'm'] : Number.NaN
    },
    expected: 'minutes or a duration such as 3d',
  },
  npm: {
    key: 'min-release-age',
    file: '.npmrc',
    homeFile: '.npmrc',
    parse: parseNpmrc,
    toMinutes: (age) => (String(age).trim() === '' ? Number.NaN : Number(age) * DAY),
    expected: 'a number of days',
  },
  bun: {
    key: 'minimumReleaseAge',
    file: 'bunfig.toml',
    homeFile: '.bunfig.toml',
    parse: parseBunfig,
    toMinutes: (age) => (typeof age === 'number' ? age / 60 : Number.NaN),
    expected: 'a number of seconds',
  },
}

/**
 * The cooldown `pm` is configured with for the project at `startDir`: the nearest config file that
 * sets one, up to the repository root, then the user's own. `startDir` null reads the user's only,
 * which is what applies to global packages. Null when nothing sets it.
 *
 * Only an explicit setting counts, not a default a newer package manager version has built in.
 * A value the package manager couldn't use is warned about, never dropped in silence: the run
 * would look exactly like one with no cooldown configured.
 */
export function readPackageManagerReleaseAge(
  pm: PackageManager,
  startDir: string | null
): PackageManagerReleaseAge | null {
  const reader = READERS[pm]
  const inProject =
    startDir === null
      ? undefined
      : findUp<PackageManagerReleaseAge | null>(startDir, (dir) => {
          const found = readFrom(reader, join(dir, reader.file), reader.file)
          if (found !== undefined) return found
          return existsSync(join(dir, '.git')) ? null : undefined
        })
  if (inProject) return inProject
  if (!reader.homeFile) return null
  return readFrom(reader, join(homedir(), reader.homeFile), `~/${reader.homeFile}`) ?? null
}

/** The cooldown one file sets; undefined when the file is missing, silent about it, or unusable. */
function readFrom(
  reader: Reader,
  path: string,
  source: string
): PackageManagerReleaseAge | undefined {
  if (!existsSync(path)) return undefined
  let settings: RawSettings
  try {
    const content = readFileSync(path, 'utf-8')
    // Most files never mention it: skip parsing them, and any syntax error that isn't ours to report.
    if (!content.includes(reader.key)) return undefined
    settings = reader.parse(content)
  } catch (error) {
    warn(`could not read ${reader.key} from ${path}: ${(error as Error).message}`)
    return undefined
  }
  if (settings.age === undefined) return undefined
  // Up, not down: a rounded window may hold a version a moment longer, never let one through early.
  const minutes = Math.ceil(reader.toMinutes(settings.age))
  if (!isValidMinimumReleaseAge(minutes)) {
    warn(
      `ignoring ${reader.key} in ${path} (expected ${reader.expected}, got ${JSON.stringify(settings.age)})`
    )
    return undefined
  }
  return { minutes, exclude: strings(settings.exclude), source }
}

/** stderr keeps `--json` stdout a pure document. */
function warn(message: string): void {
  console.error(chalk.yellow(`Warning: ${message}`))
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

/**
 * npm and Yarn globs stop at a slash, so `*-config` never matches `@scope/x-config`; inup's (and
 * pnpm's) do. Those patterns are left out, so inup holds a release a little too eagerly rather
 * than offering one the install would refuse.
 */
function unscopedSafe(value: unknown): string[] {
  return strings(value).filter((entry) => !/^[*?]/.test(entry))
}

function parseYaml(content: string): Record<string, unknown> {
  return (loadYaml().parse(content) as Record<string, unknown> | null) ?? {}
}

/** `key=value` lines; an array is `key[]=value` (or `key=value`) repeated. */
function parseNpmrc(content: string): RawSettings {
  let age: string | undefined
  const exclude: string[] = []
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*([\w-]+)(?:\[\])?\s*=\s*(.*?)\s*$/.exec(line)
    if (!match) continue
    const value = match[2].replace(/^(["'])(.*)\1$/, '$2')
    if (match[1] === 'min-release-age') age = value
    else if (match[1] === 'min-release-age-exclude') exclude.push(value)
  }
  return { age, exclude: unscopedSafe(exclude) }
}

/**
 * The two `[install]` settings of a bunfig.toml. Not a TOML parser: it knows tables, comments,
 * strings and string arrays, which is all these two keys can be written with.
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

  const age = find('minimumReleaseAge', '(.*)')?.trim()
  const exclude = find('minimumReleaseAgeExcludes', '\\[([^\\]]*)\\]') ?? ''
  return {
    age:
      age !== undefined && /^[\d_.]+$/.test(age) ? Number(age.replaceAll('_', '')) : unquote(age),
    exclude: [...exclude.matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2]),
  }
}

function unquote(value: string | undefined): string | undefined {
  return value?.replace(/^(["'])(.*)\1$/, '$2')
}

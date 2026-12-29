import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { parse as parseIni } from 'ini'
import { type ExpandedText, expandVariables } from '../expand-variables'
import { readOptionalFile, type UnreadableFileError } from '../fs/io'
import { singleLine } from '../terminal/text'
import type { PackageManager } from '../types'

/** Credentials that a file writes beside a registry and not, as an `.npmrc` does, beside its address. */
export interface Credential {
  /** The registry it is written for. Without one, the default registry of the same group. */
  registry?: string
  /** The only scope it is for. */
  scope?: string
  /** The value of the `authorization` header. */
  header: string
}

/** A setting, with how it was written where variables were filled in. */
export interface Setting extends ExpandedText {
  written?: string
}

export function filledSetting(written: string, expanded = expandVariables(written)): Setting {
  return expanded.value === written ? expanded : { ...expanded, written }
}

/** A place that npm settings come from: a file, or the environment. */
export interface NpmrcSource {
  /** The path of the file. */
  name: string
  /**
   * What a message calls it where a variable gave the path. A message never fills one in: a project
   * could have inup print any variable of the environment that way.
   */
  shown?: string
  /** By their names in an `.npmrc`, whatever the file calls them. */
  settings: Map<string, Setting>
  credentials?: Credential[]
  /**
   * Who wrote it: the user (or whoever set up the machine), or the project. It is open where the
   * project says which file is the one of the user.
   */
  owner?: 'user' | 'project'
  /** Scopes that don't use the default registry of these files, even if none is named for them. */
  scopes?: Set<string>
  /**
   * Scopes that use the default registry, whatever else is named for them, and whether that may be the
   * one of the environment. Else it is the one of the files.
   */
  scopesOnDefault?: Map<string, boolean>
  /** Why it can't be read. Nobody knows then what it says. */
  unreadable?: string
  /** A `@${SCOPE}:registry` is in here whose variable, this one, is not set. */
  scopeMissing?: string
}

/** One way to read the npm config. */
export interface NpmrcOrder {
  /**
   * Strongest first, in the order the package manager reads them. A later group counts only for the
   * packages whose registry no source of the ones before it names.
   */
  groups: NpmrcSource[][]
  /** What has to be known to tell whether this order is the right one. */
  dependsOn?: string
  /** How the user can say it. */
  remedy?: string
}

export interface NpmConfigSources {
  /**
   * The most likely order, and the others that are possible: versions of a package manager differ, or
   * a file that says whose member the project is can't be read. A registry counts only where all of
   * them agree on it.
   */
  orders: [NpmrcOrder, ...NpmrcOrder[]]
  /** The `.npmrc` of a workspace member that names registries or tokens which don't count. */
  ignored?: string
}

/** What to call a source in a message. */
export const calledOf = ({ name, shown }: NpmrcSource): string => shown ?? name

export function npmrcSource(name: string, written: Record<string, unknown>): NpmrcSource {
  const source: NpmrcSource = { name, settings: new Map() }
  for (const [writtenKey, writtenValue] of Object.entries(written)) {
    const key = expandVariables(writtenKey)
    if (key.missing && key.value.endsWith(':registry')) source.scopeMissing = key.missing
    // A key without a value reads as `true`, and a section as an object: neither is an address.
    const value = typeof writtenValue === 'string' ? writtenValue : ''
    source.settings.set(key.value, filledSetting(value))
  }
  return source
}

/** What `read` makes of a file, or a source that can't be read when it throws. */
export function sourceFrom(file: string, read: () => NpmrcSource): NpmrcSource {
  try {
    return read()
  } catch (error) {
    // Any error but an UnreadableFileError is a mistake in inup. It has no reason, but the file must
    // not pass for one that names no registry then.
    return unreadableSource({ file, reason: String((error as UnreadableFileError).reason) })
  }
}

/** A file, which need not exist, as a source: `convert` gives its settings their npm names. */
export function readSource<T>(
  file: string,
  format: string,
  parse: (text: string) => T | null,
  convert: (file: string, data: T) => NpmrcSource
): NpmrcSource {
  return sourceFrom(file, () => {
    const data = readOptionalFile<T>(file, format, parse)
    return data === null ? { name: file, settings: new Map() } : convert(file, data)
  })
}

export const readNpmrc = (file: string): NpmrcSource =>
  readSource<Record<string, unknown>>(file, 'npm config', parseIni, npmrcSource)

export function unreadableSource({
  file,
  reason,
}: Pick<UnreadableFileError, 'file' | 'reason'>): NpmrcSource {
  return { name: file, settings: new Map(), unreadable: reason }
}

/** The folder of the user, and on Windows also the one that HOME names, if that is another one. */
export function homeFolders(): string[] {
  return [...new Set([homedir(), process.env.HOME].filter(Boolean))] as string[]
}

/** `dir` and all folders above it, the nearest first. */
export function foldersFrom(dir: string): string[] {
  const parent = dirname(dir)
  return parent === dir ? [dir] : [dir, ...foldersFrom(parent)]
}

/** `read`, except that it opens no file twice. */
export function once<T>(read: (file: string) => T): (file: string) => T {
  const known = new Map<string, T>()
  return (file) => {
    const result = known.get(file) ?? read(file)
    known.set(file, result)
    return result
  }
}

/** A credential from a config file. With a variable in it that is not set, it is none. */
export function credentialIn(written: string): string {
  const { value, missing } = expandVariables(written)
  return missing ? '' : value
}

/** The header for `user:password`, which some tools let the user write in base64, too. */
export function basicAuth(login: string): string {
  return `Basic ${login.includes(':') ? Buffer.from(login).toString('base64') : login}`
}

/** What Yarn 1 and pnpm ask when nobody names a registry. */
const DEFAULT_REGISTRY = /^https:\/\/registry\.(yarnpkg\.com|npmjs\.org)\/?$/

/** The settings in the variables that begin with `prefix`, whatever their case. */
export function environmentSettings(prefix: string): Record<string, string> {
  const written: Record<string, string> = {}
  for (const [name, value = ''] of Object.entries(process.env)) {
    if (!name.toLowerCase().startsWith(prefix)) continue
    let key = name.slice(prefix.length)
    // The address that a credential is for stays as it is written, and a scope keeps its underscores.
    if (!key.startsWith('//')) key = key.toLowerCase()
    if (/^\w/.test(key)) key = key.replace(/(?!^)_/g, '-')
    written[key] = value
  }
  return written
}

export const ENVIRONMENT = 'the environment'

/** `npm_config_…` variables. An empty one counts as not set. */
export function readEnvironment(): NpmrcSource {
  const variables = Object.entries(environmentSettings('npm_config_'))
  const written = Object.fromEntries(variables.filter(([, value]) => value))
  // To the scripts they run, Yarn 1 and pnpm up to 10 pass on their default registry as if somebody
  // had chosen it: Yarn even where an .npmrc names another one, pnpm where it could not read that.
  const passesOnDefault = /^(yarn|pnpm)\//.test(process.env.npm_config_user_agent ?? '')
  if (passesOnDefault && DEFAULT_REGISTRY.test(written.registry)) delete written.registry
  return npmrcSource(ENVIRONMENT, written)
}

const isWindows = (): boolean => process.platform === 'win32'

/** Where Node.js is installed. npm comes with it: beside node.exe on Windows, else in `lib`. */
export function nodePrefix(): string {
  const folder = dirname(process.execPath)
  return isWindows() ? folder : dirname(folder)
}

/**
 * The npmrc that comes with npm. That may be another npm than the one beside Node.js: Homebrew says
 * in there that the prefix is not the folder that Node.js is in.
 */
function readBuiltinNpmrc(besideNode: string): NpmrcSource {
  const windows = isWindows()
  const program = (process.env.PATH ?? '')
    .split(delimiter)
    // `npm run` and `npx` put the programs of the project first. A terminal doesn't have them.
    .filter((folder) => folder && !/[/\\]node_modules[/\\]\.bin[/\\]?$/.test(folder))
    .map((folder) => join(folder, windows ? 'npm.cmd' : 'npm'))
    .find((file) => existsSync(file))
  const onPath =
    program &&
    (windows
      ? join(dirname(program), 'node_modules', 'npm', 'npmrc')
      : join(dirname(realpathSync(program)), '..', 'npmrc'))
  return readNpmrc(onPath && existsSync(onPath) ? onPath : join(besideNode, 'npm', 'npmrc'))
}

/** Where a file or a folder is, whether it is the user who says so, and what a message calls it. */
type Place = { path: string } & Pick<NpmrcSource, 'owner' | 'shown'>

/** A path as it is written: `~` is the folder of the user, and a relative one starts at `from`. */
export function pathAsWritten(path: string, from: string): string {
  const home = process.env.HOME || homedir()
  return /^~[/\\]/.test(path) ? join(home, path.slice(2)) : resolve(from, path)
}

/**
 * The files of the user and of the machine: `~/.npmrc`, `<prefix>/etc/npmrc` and the npmrc that
 * comes with npm. Any of these may move the ones after it, and in npm the project may, too.
 */
export function readMachineFiles(
  read: (file: string) => NpmrcSource,
  env: NpmrcSource,
  project: NpmrcSource,
  dir: string,
  packageManager: PackageManager,
  /** The file of the user, where the package manager says it in its own way. */
  userFile?: Omit<Place, 'owner'>
): NpmrcSource[] {
  const home = process.env.HOME || homedir()
  const placeIn = (
    key: string,
    sources: NpmrcSource[],
    called = (setting: string) => `the file that ${setting} names`
  ): Place | undefined => {
    const source = sources.find((candidate) => candidate.settings.get(key)?.value)
    if (!source) return undefined
    const { value, written } = source.settings.get(key) as Setting
    const owner = source === env || source.owner === 'user' ? 'user' : undefined
    const shown =
      written === undefined
        ? undefined
        : called(`${key}=${singleLine(written)} in ${calledOf(source)}`)
    // A variable means the folder where inup was started, a file the project it is read for.
    return { path: pathAsWritten(value, source === env ? process.cwd() : dir), owner, shown }
  }
  const readPlace = ({ path, owner, shown }: Place): NpmrcSource => ({
    ...read(path),
    owner,
    shown,
  })

  const besideNode = join(nodePrefix(), isWindows() ? '' : 'lib', 'node_modules')
  const builtin: NpmrcSource = { ...readBuiltinNpmrc(besideNode), owner: 'user' }

  // Only npm lets a project name these files, too: the user's one before the user can, the global one
  // after that.
  const own = packageManager === 'npm' ? [project] : []
  const user = readPlace(
    userFile
      ? { ...userFile, owner: 'user' }
      : (placeIn('userconfig', [env, ...own, builtin]) ?? {
          path: join(home, '.npmrc'),
          owner: 'user',
        })
  )

  const chosen = [env, user, builtin]
  // `pnpm run` of pnpm 10 passes on a file of its own as the global one, and npm's under this name.
  const named =
    placeIn('npm-globalconfig', [env]) ?? placeIn('globalconfig', [env, user, ...own, builtin])
  const fallback: Place = { path: process.env.PREFIX || nodePrefix(), owner: 'user' }
  const prefixes = [
    placeIn('prefix', chosen, (setting) => `the etc/npmrc of ${setting}`) ?? fallback,
  ]
  // Some versions of pnpm and Yarn 1 look only there, whatever the prefix of npm is.
  if (packageManager !== 'npm') prefixes.push(fallback)
  const globals = named
    ? [named]
    : prefixes.map((place) => ({ ...place, path: join(place.path, 'etc', 'npmrc') }))
  const byPath = new Map(globals.map((place) => [place.path, place]))
  return [user, ...[...byPath.values()].map(readPlace), builtin]
}

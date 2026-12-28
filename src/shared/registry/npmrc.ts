import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { parse as parseIni } from 'ini'
import { readOptionalFile, type UnreadableFileError } from '../fs/io'
import { PackageManagerDetector } from '../package-manager'
import type { PackageManager } from '../types'
import { findListingRoot, findPnpmWorkspace } from '../workspace'

export interface NpmrcSetting {
  /** With every `${VARIABLE}` filled in. One that is not set stays as it is written, as in npm. */
  value: string
  /** The variable that is not set. */
  missing?: string
}

/** A place that npm settings come from: a file, or the environment. */
export interface NpmrcSource {
  /** What to call it in a message: the path of the file. */
  name: string
  settings: Map<string, NpmrcSetting>
  /** Why it can't be read. Nobody knows then what it says. */
  unreadable?: string
  /** A `@${SCOPE}:registry` is in here whose variable, this one, is not set. */
  scopeMissing?: string
}

/** One way to read the npm config. */
export interface NpmrcOrder {
  /** Strongest first, in the order the package manager reads them. */
  sources: NpmrcSource[]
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

const VARIABLE = /(?<!\\)(\\*)\$\{([^${}:?-]+)(\?|(:?)-([^${}]*))?\}/g

/** Fills in `${NAME}`, npm's `${NAME?}` (empty when not set) and pnpm's `${NAME:-default}`. */
function expand(text: string): NpmrcSetting {
  let missing: string | undefined
  const value = text.replace(
    VARIABLE,
    (written, escapes: string, name: string, modifier?: string, colon?: string, fallback = '') => {
      if (escapes.length % 2 === 1) return written.slice((escapes.length + 1) / 2)
      const set = process.env[name]
      // `:-` stands in for an empty variable, too.
      const found = colon && set === '' ? undefined : set
      if (found === undefined && !modifier) missing ??= name
      return escapes.slice(escapes.length / 2) + (found ?? (modifier ? fallback : `\${${name}}`))
    }
  )
  return missing === undefined ? { value } : { value, missing }
}

export function npmrcSource(name: string, written: Record<string, unknown>): NpmrcSource {
  const source: NpmrcSource = { name, settings: new Map() }
  for (const [writtenKey, writtenValue] of Object.entries(written)) {
    const key = expand(writtenKey)
    if (key.missing && key.value.endsWith(':registry')) source.scopeMissing = key.missing
    // A key without a value reads as `true`, and a section as an object: neither is an address.
    source.settings.set(key.value, expand(typeof writtenValue === 'string' ? writtenValue : ''))
  }
  return source
}

function readNpmrc(file: string): NpmrcSource {
  try {
    return npmrcSource(file, readOptionalFile(file, 'npm config', parseIni) ?? {})
  } catch (error) {
    return unreadableSource(error)
  }
}

function unreadableSource(error: unknown): NpmrcSource {
  // The only error there is: all of this reads files through `readOptionalFile`.
  const { file, reason } = error as UnreadableFileError
  return { name: file, settings: new Map(), unreadable: reason }
}

/** What Yarn 1 and pnpm ask when nobody names a registry. */
const DEFAULT_REGISTRY = /^https:\/\/registry\.(yarnpkg\.com|npmjs\.org)\/?$/

/** `npm_config_…` variables. An empty one counts as not set. */
function readEnvironment(): NpmrcSource {
  // To the scripts they run, Yarn 1 and pnpm up to 10 pass on their default registry as if somebody
  // had chosen it: Yarn even where an .npmrc names another one, pnpm where it could not read that.
  const passesOnDefault = /^(yarn|pnpm)\//.test(process.env.npm_config_user_agent ?? '')
  const written: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || !/^npm_config_/i.test(name)) continue
    let key = name.slice('npm_config_'.length)
    // The address that a credential is for stays as it is written, and a scope keeps its underscores.
    if (!key.startsWith('//')) key = key.toLowerCase()
    if (/^\w/.test(key)) key = key.replace(/(?!^)_/g, '-')
    if (key === 'registry' && passesOnDefault && DEFAULT_REGISTRY.test(value)) continue
    written[key] = value
  }
  return npmrcSource('the environment', written)
}

/**
 * The npmrc that comes with npm. That may be another npm than the one beside Node.js: Homebrew says
 * in there that the prefix is not the folder that Node.js is in.
 */
function readBuiltinNpmrc(besideNode: string): NpmrcSource {
  const windows = process.platform === 'win32'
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

/**
 * The files of the user and of the machine: `~/.npmrc`, `<prefix>/etc/npmrc` and the npmrc that
 * comes with npm. Any of these may move the ones after it, and in npm the project may, too.
 */
function readMachineFiles(
  env: NpmrcSource,
  project: NpmrcSource,
  dir: string,
  packageManager: PackageManager
): NpmrcSource[] {
  const home = process.env.HOME || homedir()
  const pathIn = (key: string, sources: NpmrcSource[]) => {
    const source = sources.find((candidate) => candidate.settings.get(key)?.value)
    const path = source?.settings.get(key)?.value
    if (!path) return undefined
    if (/^~[/\\]/.test(path)) return join(home, path.slice(2))
    // A variable means the folder where inup was started, a file the project it is read for.
    return resolve(source === env ? process.cwd() : dir, path)
  }

  // Node.js comes with npm: next to node.exe on Windows, else in <prefix>/lib beside <prefix>/bin.
  const windows = process.platform === 'win32'
  const nodeDir = dirname(process.execPath)
  const nodePrefix = windows ? nodeDir : dirname(nodeDir)
  const builtin = readBuiltinNpmrc(join(nodePrefix, windows ? '' : 'lib', 'node_modules'))

  // Only npm lets a project name these files, too: the user's one before the user can, the global one
  // after that.
  const own = packageManager === 'npm' ? [project] : []
  const user = readNpmrc(pathIn('userconfig', [env, ...own, builtin]) ?? join(home, '.npmrc'))

  const chosen = [env, user, builtin]
  // `pnpm run` of pnpm 10 passes on a file of its own as the global one, and npm's under this name.
  const named =
    pathIn('npm-globalconfig', [env]) ?? pathIn('globalconfig', [env, user, ...own, builtin])
  const fallback = process.env.PREFIX || nodePrefix
  const prefixes = [pathIn('prefix', chosen) ?? fallback]
  // Some versions of pnpm and Yarn 1 look only there, whatever the prefix of npm is.
  if (packageManager !== 'npm') prefixes.push(fallback)
  const globals = named ? [named] : prefixes.map((prefix) => join(prefix, 'etc', 'npmrc'))
  return [user, ...[...new Set(globals)].map(readNpmrc), builtin]
}

/** The `.npmrc` files of all folders above `dir`, the nearest first. */
function readNpmrcAbove(dir: string): NpmrcSource[] {
  const parent = dirname(dir)
  return parent === dir ? [] : [readNpmrc(join(parent, '.npmrc')), ...readNpmrcAbove(parent)]
}

/** A folder as a program started there sees it: without links, in the case of the file system. */
function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder)
  } catch {
    return folder
  }
}

/**
 * Everything that npm settings come from for the project in `folder`: the files that its package
 * manager reads, in its order.
 *
 * In a member of a workspace, npm, Bun, pnpm 11 and newer versions read the `.npmrc` of the root
 * and ignore the member's own. Older versions of pnpm put the member's before the root's, and do so
 * in every project below the root, listed or not. Yarn 1 knows no root: it reads the member's, then
 * the user's, then those of all folders above.
 */
export function readNpmConfig(folder: string, chosen?: PackageManager): NpmConfigSources {
  const dir = realFolder(folder)
  const env = readEnvironment()

  const pnpm = findPnpmWorkspace(dir)
  const listing = findListingRoot(
    dir,
    (root) => chosen ?? PackageManagerDetector.detectQuietly(root) ?? 'npm'
  )
  // Of two workspaces that list the project, the nearer one says which package manager it is.
  const isPnpmMember = pnpm?.lists && pnpm.root.length >= (listing.root ?? '').length
  const packageManager =
    chosen ??
    (isPnpmMember ? 'pnpm' : PackageManagerDetector.detectQuietly(listing.root ?? dir)) ??
    (pnpm ? 'pnpm' : 'npm')

  if (packageManager === 'pnpm' && pnpm?.unreadable) {
    return { orders: [{ sources: [env, unreadableSource(pnpm.unreadable)] }] }
  }

  const root = (packageManager === 'pnpm' ? pnpm?.lists && pnpm.root : listing.root) || dir
  const project = readNpmrc(join(root, '.npmrc'))
  const own = readNpmrc(join(dir, '.npmrc'))
  const machine = readMachineFiles(env, project, dir, packageManager)

  // How older versions do it, and the first major version that does it otherwise.
  let older: { sources: NpmrcSource[]; until: number; root: string } | undefined
  if (packageManager === 'yarn') {
    older = { sources: [env, own, ...machine, ...readNpmrcAbove(dir)], until: 2, root }
  } else if (packageManager === 'pnpm' && pnpm && pnpm.root !== dir) {
    const outer = readNpmrc(join(pnpm.root, '.npmrc'))
    older = { sources: [env, own, outer, ...machine], until: 11, root: pnpm.root }
  }
  const major =
    older &&
    (PackageManagerDetector.majorVersion(older.root, packageManager) ??
      PackageManagerDetector.majorVersion(dir, packageManager))
  if (older && major !== undefined && major < older.until) return { orders: [older] }

  const config: NpmConfigSources = { orders: [{ sources: [env, project, ...machine] }] }
  if (older && major === undefined) {
    config.orders.push({
      sources: older.sources,
      dependsOn: `the version of ${packageManager}`,
      remedy: '"packageManager" in package.json can say which version it is',
    })
  } else if (
    root !== dir &&
    [...own.settings.keys()].some((key) => /^\/\/|(^|:)registry$/.test(key))
  ) {
    config.ignored = own.name
  }
  if (packageManager !== 'pnpm') {
    for (const { file, reason } of listing.unreadable) {
      const beside = readNpmrc(join(dirname(file), '.npmrc'))
      // The user's own file is read anyway, and never as the one of a project.
      if (beside.name === machine[0].name || (!beside.settings.size && !beside.unreadable)) continue
      config.orders.push({
        sources: [env, beside, ...machine],
        dependsOn: `${file}, which could not be read (${reason})`,
      })
    }
  }
  return config
}

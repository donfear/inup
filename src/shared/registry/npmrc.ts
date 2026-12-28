import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parse as parseIni } from 'ini'
import { readOptionalFile, type UnreadableFileError } from '../fs/io'
import { PackageManagerDetector } from '../package-manager'
import type { PackageManager } from '../types'
import { type DeclaringWorkspace, findDeclaringWorkspace } from '../workspace'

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

export interface NpmConfigSources {
  packageManager: PackageManager
  /**
   * The sources, strongest first, in the order the package manager reads them. There are two orders
   * when its versions differ and it can't be told which version this project uses.
   */
  orders: NpmrcSource[][]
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

/** `npm_config_…` variables. An empty one counts as not set. */
function readEnvironment(): NpmrcSource {
  const written: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (!value || !/^npm_config_/i.test(name)) continue
    const key = name.slice('npm_config_'.length)
    // The name of a scope or a registry stays as it is written.
    written[/^(@|\/\/)/.test(key) ? key : key.toLowerCase().replace(/(?!^)_/g, '-')] = value
  }
  return npmrcSource('the environment', written)
}

/**
 * The files of the user and of the machine: `~/.npmrc`, `<prefix>/etc/npmrc` and the npmrc that
 * comes with npm. Any of these may move the ones after it, and in npm the project may, too.
 */
function readMachineFiles(env: NpmrcSource, project: NpmrcSource, dir: string): NpmrcSource[] {
  const home = process.env.HOME || homedir()
  const pathIn = (key: string, sources: NpmrcSource[]) => {
    const path = sources.map((source) => source.settings.get(key)?.value).find(Boolean)
    return path && resolve(dir, /^~[/\\]/.test(path) ? join(home, path.slice(2)) : path)
  }

  // Node.js comes with npm: next to node.exe on Windows, else in <prefix>/lib beside <prefix>/bin.
  const windows = process.platform === 'win32'
  const nodeDir = dirname(process.execPath)
  const nodePrefix = windows ? nodeDir : dirname(nodeDir)
  const modules = join(nodePrefix, windows ? '' : 'lib', 'node_modules')
  const builtin = readNpmrc(join(modules, 'npm', 'npmrc'))

  const user = readNpmrc(pathIn('userconfig', [env, project, builtin]) ?? join(home, '.npmrc'))
  const chosen = [env, user, builtin]
  const prefix = pathIn('prefix', chosen) ?? (process.env.PREFIX || nodePrefix)
  const global = readNpmrc(pathIn('globalconfig', chosen) ?? join(prefix, 'etc', 'npmrc'))
  return [user, global, builtin]
}

/** The `.npmrc` files of all folders above `dir`, the nearest first. */
function readNpmrcAbove(dir: string): NpmrcSource[] {
  const parent = dirname(dir)
  return parent === dir ? [] : [readNpmrc(join(parent, '.npmrc')), ...readNpmrcAbove(parent)]
}

/**
 * Everything that npm settings come from for the project in `dir`: exactly the files that its
 * package manager reads, in its order.
 *
 * In a member of a workspace, npm, Bun, pnpm 11 and newer versions read the `.npmrc` of the root
 * and ignore the member's own. Older versions of pnpm put the member's before the root's. Yarn 1
 * knows no root: it reads the member's, then the user's, then those of all folders above.
 */
export function readNpmConfig(dir: string, chosen?: PackageManager): NpmConfigSources {
  const env = readEnvironment()
  let workspace: DeclaringWorkspace | null
  try {
    workspace = findDeclaringWorkspace(dir)
  } catch (error) {
    return { packageManager: chosen ?? 'npm', orders: [[env, unreadableSource(error)]] }
  }

  const root = workspace?.root ?? dir
  const packageManager =
    chosen ?? (workspace?.pnpm ? 'pnpm' : PackageManagerDetector.detectQuietly(root))
  const major = PackageManagerDetector.majorVersion(root, packageManager)

  const project = readNpmrc(join(root, '.npmrc'))
  const own = readNpmrc(join(dir, '.npmrc'))
  // Only npm lets a project name the user's file.
  const naming = packageManager === 'npm' ? project : npmrcSource('', {})
  const machine = readMachineFiles(env, naming, dir)

  const current: NpmConfigSources = { packageManager, orders: [[env, project, ...machine]] }
  if (workspace && [...own.settings.keys()].some((key) => /^\/\/|(^|:)registry$/.test(key))) {
    current.ignored = own.name
  }

  // How older versions do it, and the first major version that does it as above.
  const before: [order: NpmrcSource[], until: number] | null =
    packageManager === 'yarn'
      ? [[env, own, ...machine, ...readNpmrcAbove(dir)], 2]
      : packageManager === 'pnpm' && workspace
        ? [[env, own, project, ...machine], 11]
        : null
  if (!before || (major ?? 0) >= before[1]) return current
  return {
    packageManager,
    orders: major === undefined ? [...current.orders, before[0]] : [before[0]],
  }
}

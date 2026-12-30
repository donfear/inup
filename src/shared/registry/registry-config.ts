import { dirname, resolve } from 'node:path'
import { unescape as decodeText } from 'node:querystring'
import { NPM_REGISTRY_URL } from '../config'
import type { PackageManager } from '../types'
import { readNpmConfig } from './npm-config'
import {
  basicAuth,
  calledOf,
  ENVIRONMENT,
  foldersFrom,
  type NpmConfigSources,
  type NpmrcOrder,
  type NpmrcSource,
  npmrcSource,
} from './npmrc'

/**
 * Where to fetch a package's metadata from, resolved from the npm config of the project: the files
 * its package manager reads, `.npmrc` or others, and its environment variables.
 *
 * Resolution is npm's own model: a package's scope selects the registry (`@scope:registry`), falling
 * back to the default `registry` key, falling back to the public registry. Credentials are matched
 * against that registry's URL (`//host/path/:_authToken`, `:username`/`:_password`, legacy `:_auth`),
 * with `${ENV_VAR}` values expanded — so tokens are only ever sent to the registry the npm config
 * binds them to. A token that a file writes beside a registry belongs to that registry.
 *
 * It fails closed. Where the config names a registry and it can't be told which one, there is no
 * target, and nobody is asked: the public registry must not learn the names of private packages.
 */
export interface RegistryTarget {
  /** Origin the HTTP pool connects to, e.g. `https://registry.company.com`. */
  origin: string
  /** What to print instead of the origin, where a variable gave it. */
  shown?: string
  /** Registry URL path prefix ('' for npmjs; Artifactory-style registries nest under one). */
  pathPrefix: string
  /** `authorization` header value (`Bearer …` / `Basic …`) when credentials are configured. */
  authHeader?: string
}

/** npmrc key/value overrides; lets tests stay independent of the machine's real config. */
export type NpmrcOverride = Record<string, string>

/** Scope of a package name (`@scope/pkg` → `@scope`), or undefined when unscoped. */
export function scopeOfPackage(packageName: string): string | undefined {
  if (!packageName.startsWith('@')) return undefined
  const slash = packageName.indexOf('/')
  return slash > 0 ? packageName.slice(0, slash) : undefined
}

interface NpmConfig extends NpmConfigSources {
  /** What the config says that could not be used, for the user to read. */
  issues: Set<string>
}

const targetByScope = new Map<string, RegistryTarget | null>()
let config: NpmConfig | undefined

// The scanned project (`--dir`) whose config applies; unset means the working directory.
let projectDir: string | undefined
let projectManager: PackageManager | undefined

/**
 * Resolve npm config for the project at `dir` from now on, not the working directory's.
 * `packageManager` is the one the user chose; without it, it is detected.
 */
export function useNpmConfigFrom(dir: string, packageManager?: PackageManager): void {
  const project = resolve(dir)
  if (project === projectDir && packageManager === projectManager) return
  projectDir = project
  projectManager = packageManager
  forgetConfig()
}

function forgetConfig(): void {
  config = undefined
  targetByScope.clear()
}

function loadConfig(): NpmConfig {
  config ??= withIssues(readNpmConfig(projectDir ?? process.cwd(), projectManager))
  return config
}

function withIssues(sources: NpmConfigSources): NpmConfig {
  // Whether a later group matters shows when it is asked.
  const unreadable = sources.orders
    .flatMap(({ groups }) => groups[0])
    .filter((source) => source.unreadable)
  const issues = new Set(unreadable.map(unreadableIssue))
  if (sources.ignored) {
    issues.add(`${sources.ignored} is ignored: in a workspace, only the .npmrc of the root counts`)
  }
  return { ...sources, issues }
}

/**
 * What the npm config says that could not be used: files, and the addresses of the registries that
 * were needed so far. Never holds a value from the config, which may be a credential.
 */
export function npmConfigIssues(): string[] {
  // Sorted: a registry's address is judged when its first package is looked up.
  return [...loadConfig().issues].sort()
}

/** Packages that are not looked up, under the issue of the npm config that is why. */
export interface RegistryRefusal {
  configIssue: string
  packages: string[]
}

export function registryRefusals(packageNames: string[]): RegistryRefusal[] {
  const refused = new Map<string, string[]>()
  for (const name of packageNames) {
    const { issue } = agreedRegistry(scopeOfPackage(name), loadConfig())
    if (issue) refused.set(issue, [...(refused.get(issue) ?? []), name])
  }
  return Array.from(refused, ([configIssue, packages]) => ({ configIssue, packages }))
}

/**
 * Whether every registry that the npm config names, for a scope or for the rest, is npm's own: then
 * no lookup goes anywhere else. Known before the first package is.
 */
export function namesOnlyNpmRegistry(): boolean {
  return loadConfig()
    .orders.flatMap(({ groups }) => groups.flat())
    .every(({ settings }) =>
      [...settings].every(
        ([key, { value }]) =>
          (key !== 'registry' && !key.endsWith(':registry')) ||
          (URL.canParse(value) && new URL(value).origin === NPM_REGISTRY_URL)
      )
    )
}

/** The registry that serves `packageName`, or null when the npm config leaves that open. */
export function registryTargetFor(
  packageName: string,
  npmrc?: NpmrcOverride
): RegistryTarget | null {
  const scope = scopeOfPackage(packageName)
  if (npmrc) {
    const sources = [npmrcSource('the given settings', npmrc)]
    return resolveTarget(scope, withIssues({ orders: [{ groups: [sources] }] }))
  }
  const cached = targetByScope.get(scope ?? '')
  if (cached !== undefined) return cached
  const target = resolveTarget(scope, loadConfig())
  targetByScope.set(scope ?? '', target)
  return target
}

/** What the sources say about a scope: an address, or why there is none. */
type Registry =
  | {
      url: URL
      /** The header for a user and a password in the address. */
      login?: string
      key: string
      source?: string
      shown?: string
      issue?: undefined
    }
  | { url?: undefined; login?: undefined; shown?: undefined; issue: string }

const packagesOf = (key: string): string =>
  key === 'registry'
    ? 'packages without a registry of their own scope'
    : `${key.slice(0, -':registry'.length)} packages`

const unreadableIssue = (source: NpmrcSource): string =>
  `could not read ${calledOf(source)} (${source.unreadable}), so packages whose registry it may name are not looked up`

const unsetVariable = (name: string): string => `uses \${${name}}, which is not set`

function registryIn(groups: NpmrcSource[][], scope: string | undefined): Registry {
  for (const sources of groups) {
    const registry = namedRegistry(sources, scope)
    if (registry) return registry
  }
  return { url: directoryUrl(NPM_REGISTRY_URL), key: 'registry' }
}

function namedRegistry(sources: NpmrcSource[], scope: string | undefined): Registry | undefined {
  const keys = scope ? [`${scope}:registry`] : []
  if (!scope || !sources.some(({ scopes }) => scopes?.has(scope))) keys.push('registry')
  for (const key of keys) {
    for (const source of sources) {
      if (source.unreadable) return { issue: unreadableIssue(source) }
      const isScope = scope && key !== 'registry'
      const isAnyDefault = isScope ? source.scopesOnDefault?.get(scope) : undefined
      if (isAnyDefault !== undefined) {
        const files = sources.filter(({ name }) => name !== ENVIRONMENT)
        return namedRegistry(isAnyDefault ? sources : files, undefined)
      }
      const setting = source.settings.get(key)
      if (setting) {
        const problem = setting.missing ? unsetVariable(setting.missing) : badAddress(setting.value)
        if (problem) {
          return {
            issue: `${key} in ${calledOf(source)} ${problem}, so ${packagesOf(key)} are not looked up`,
          }
        }
        const url = directoryUrl(setting.value)
        const isTold = setting.written === undefined || saysOrigin(setting.written, url)
        return {
          url,
          login: loginIn(setting.value),
          key,
          source: calledOf(source),
          shown: isTold
            ? undefined
            : `the registry that ${key} in ${calledOf(source)} takes from a variable`,
        }
      }
      if (source.scopeMissing && key !== 'registry') {
        return {
          issue: `a scope in ${calledOf(source)} ${unsetVariable(source.scopeMissing)}, so scoped packages without a registry of their own are not looked up`,
        }
      }
    }
  }
  return undefined
}

function badAddress(address: string): string | null {
  if (address === '') return 'is empty'
  if (address.includes('${')) return 'has a variable in it, which is not filled in there'
  // `localhost:4873` is a URL, too: one with the protocol `localhost:`.
  const isWeb = URL.canParse(address) && /^https?:$/.test(new URL(address).protocol)
  return isWeb ? null : 'is not a web address'
}

/** Whether the origin of `url` stands in the address as written, so that printing it tells no more. */
const saysOrigin = (written: string, url: URL): boolean =>
  URL.canParse(written) && new URL(written).origin === url.origin

function directoryUrl(address: string): URL {
  const url = new URL(address)
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  url.username = ''
  url.password = ''
  return url
}

/** All package managers send the login in `https://user:password@…` to that registry. */
function loginIn(address: string): string | undefined {
  const { username, password } = new URL(address)
  if (!username && !password) return undefined
  return basicAuth(`${decodeText(username)}:${decodeText(password)}`)
}

/** The registry of a scope that all possible orders of the config agree on. */
function agreedRegistry(scope: string | undefined, { orders }: NpmConfig): Registry {
  const first = registryIn(orders[0].groups, scope)
  if (!first.url) return first
  for (const { groups, dependsOn, remedy } of orders.slice(1)) {
    const other = registryIn(groups, scope)
    if (!other.url) return other
    if (other.url.href === first.url.href) continue
    const files = [first.source, other.source].filter(Boolean)
    const which = files.length > 1 ? `which of ${files.join(' and ')}` : `whether ${files[0]}`
    const key = [first.key, other.key].find((candidate) => candidate !== 'registry') ?? 'registry'
    const issue = `${which} names the registry depends on ${dependsOn}, so ${packagesOf(key)} are not looked up`
    return { issue: remedy ? `${issue}. ${remedy}` : issue }
  }
  return first
}

/**
 * registry-auth-token brings @pnpm/npm-conf, which sets HOME to the user's folder as the system knows
 * it, as soon as it is loaded. On Windows a HOME that the user chose can be another folder. npm looks
 * for the .npmrc there, and so does every program that inup starts, so HOME stays as it was.
 */
function loadAuthToken(): typeof import('registry-auth-token') {
  const { HOME } = process.env
  const getAuthToken = require('registry-auth-token')
  if (HOME === undefined) delete process.env.HOME
  else process.env.HOME = HOME
  return getAuthToken
}

/** The header from a credential that a file writes beside a registry: this one, for this scope. */
function headerFor(
  registry: URL,
  scope: string | undefined,
  orders: NpmrcOrder[]
): string | undefined {
  const fitting = orders
    .flatMap(({ groups }) => groups)
    .flatMap((group) =>
      group
        .flatMap(({ credentials = [] }) => credentials)
        .filter((credential) => {
          if (credential.scope && credential.scope !== scope) return false
          if (credential.registry === undefined) {
            return registryIn([group], undefined).url?.href === registry.href
          }
          // Yarn's `npmRegistries` takes `//host/path` for an address, too.
          const address = credential.registry.replace(/^\/\//, `${registry.protocol}//`)
          return URL.canParse(address) && directoryUrl(address).href === registry.href
        })
    )
  return (fitting.find((credential) => credential.scope) ?? fitting[0])?.header
}

/** The settings that registry-auth-token looks for credentials in. */
function credentialsFor(registry: URL, orders: NpmrcOrder[]): NpmrcOverride {
  const npmrc: NpmrcOverride = {}
  for (const source of orders.flatMap(({ groups }) => groups.flat()).reverse()) {
    for (const [key, { value, missing }] of source.settings) {
      if (!key.startsWith('//')) continue
      // Half a credential is none: an anonymous request may still work.
      if (missing) delete npmrc[key]
      else npmrc[key] = value
    }
  }

  // An unscoped `_auth` belongs to the default registry. registry-auth-token would offer it to every
  // registry it has nothing better for, which hands the credential to whoever runs them.
  const { groups } = orders[0]
  const holders = groups.flat().filter(({ settings }) => settings.has('_auth'))
  const holder = [holders[0], holders.find(({ name }) => name === ENVIRONMENT)].find(
    (source) =>
      source && registryIn(groupsKnownTo(source, groups), undefined).url?.href === registry.href
  )
  const auth = holder?.settings.get('_auth')
  if (auth && !auth.missing) npmrc._auth = auth.value
  return npmrc
}

/**
 * Where the default registry for an `_auth` may stand. One in a variable is set for this run, so it
 * goes to the registry of this run, whoever names that. One in a file goes to a registry that the
 * file names itself, or else a weaker file of the user. For a file of a project that may also be a
 * weaker one in the same folder or further up. What stands further down may be somebody else's.
 */
function groupsKnownTo(holder: NpmrcSource, groups: NpmrcSource[][]): NpmrcSource[][] {
  if (holder.name === ENVIRONMENT) return groups
  const folders = foldersFrom(dirname(holder.name))
  const isKnown = ({ name, owner }: NpmrcSource) => {
    if (name === holder.name || owner === 'user') return true
    if (holder.owner !== 'project' || name === ENVIRONMENT) return false
    return owner !== 'project' || folders.includes(dirname(name))
  }
  const sources = groups.flat()
  return [sources.slice(sources.indexOf(holder)).filter(isKnown)]
}

function resolveTarget(scope: string | undefined, npmConfig: NpmConfig): RegistryTarget | null {
  const { url, login, shown, issue } = agreedRegistry(scope, npmConfig)
  if (!url) {
    npmConfig.issues.add(issue)
    return null
  }

  return {
    origin: url.origin,
    ...(shown === undefined ? {} : { shown }),
    pathPrefix: url.pathname.replace(/\/$/, ''),
    authHeader: headerFor(url, scope, npmConfig.orders) ?? npmrcHeader(url, npmConfig) ?? login,
  }
}

function npmrcHeader(url: URL, { orders }: NpmConfig): string | undefined {
  const auth = loadAuthToken()(url.href, { recursive: true, npmrc: credentialsFor(url, orders) })
  // registry-auth-token stringifies an unset ${ENV_VAR} reference into the
  // literal "undefined". Sending `Bearer undefined` guarantees a 401 where an
  // anonymous request might succeed, so treat it as no credentials.
  return auth?.token && auth.token !== 'undefined' ? `${auth.type} ${auth.token}` : undefined
}

/** Test helper: forget the project directory and memoized resolutions. */
export function clearRegistryTargetCache(): void {
  projectDir = undefined
  projectManager = undefined
  forgetConfig()
}

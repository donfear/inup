import { resolve } from 'node:path'
import { NPM_REGISTRY_URL } from '../config'
import type { PackageManager } from '../types'
import {
  type NpmConfigSources,
  type NpmrcOrder,
  type NpmrcSource,
  npmrcSource,
  readNpmConfig,
} from './npmrc'

/**
 * Where to fetch a package's metadata from, resolved from the npm config of the project: the
 * `.npmrc` files its package manager reads, and `npm_config_*` environment variables.
 *
 * Resolution is npm's own model: a package's scope selects the registry (`@scope:registry`), falling
 * back to the default `registry` key, falling back to the public registry. Credentials are matched
 * against that registry's URL (`//host/path/:_authToken`, `:username`/`:_password`, legacy `:_auth`),
 * with `${ENV_VAR}` values expanded — so tokens are only ever sent to the registry the npm config
 * binds them to.
 *
 * It fails closed. Where the config names a registry and it can't be told which one, there is no
 * target, and nobody is asked: the public registry must not learn the names of private packages.
 */
export interface RegistryTarget {
  /** Origin the HTTP pool connects to, e.g. `https://registry.company.com`. */
  origin: string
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
  const unreadable = sources.orders
    .flatMap((order) => order.sources)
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

/** The registry that serves `packageName`, or null when the npm config leaves that open. */
export function registryTargetFor(
  packageName: string,
  npmrc?: NpmrcOverride
): RegistryTarget | null {
  const scope = scopeOfPackage(packageName)
  if (npmrc) {
    const sources = [npmrcSource('the given settings', npmrc)]
    return resolveTarget(scope, withIssues({ orders: [{ sources }] }))
  }
  const cached = targetByScope.get(scope ?? '')
  if (cached !== undefined) return cached
  const target = resolveTarget(scope, loadConfig())
  targetByScope.set(scope ?? '', target)
  return target
}

/** What one order of the sources says about a scope: an address, or why there is none. */
type Registry =
  | { url: URL; key: string; source?: string; issue?: undefined }
  | { url?: undefined; issue: string }

const packagesOf = (key: string): string =>
  key === 'registry'
    ? 'packages without a registry of their own scope'
    : `${key.slice(0, -':registry'.length)} packages`

const unreadableIssue = ({ name, unreadable }: NpmrcSource): string =>
  `could not read ${name} (${unreadable}), so packages whose registry it may name are not looked up`

const unsetVariable = (name: string): string => `uses \${${name}}, which is not set`

function registryIn(sources: NpmrcSource[], scope: string | undefined): Registry {
  for (const key of scope ? [`${scope}:registry`, 'registry'] : ['registry']) {
    for (const source of sources) {
      if (source.unreadable) return { issue: unreadableIssue(source) }
      const setting = source.settings.get(key)
      if (setting) {
        const problem = setting.missing ? unsetVariable(setting.missing) : badAddress(setting.value)
        return problem
          ? {
              issue: `${key} in ${source.name} ${problem}, so ${packagesOf(key)} are not looked up`,
            }
          : { url: directoryUrl(setting.value), key, source: source.name }
      }
      if (source.scopeMissing && key !== 'registry') {
        return {
          issue: `a scope in ${source.name} ${unsetVariable(source.scopeMissing)}, so scoped packages without a registry of their own are not looked up`,
        }
      }
    }
  }
  return { url: directoryUrl(NPM_REGISTRY_URL), key: 'registry' }
}

function badAddress(address: string): string | null {
  if (address === '') return 'is empty'
  // `localhost:4873` is a URL, too: one with the protocol `localhost:`.
  const isWeb = URL.canParse(address) && /^https?:$/.test(new URL(address).protocol)
  return isWeb ? null : 'is not a web address'
}

function directoryUrl(address: string): URL {
  const url = new URL(address)
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}

/** The registry of a scope that all possible orders of the config agree on. */
function agreedRegistry(scope: string | undefined, { orders }: NpmConfig): Registry {
  const first = registryIn(orders[0].sources, scope)
  if (!first.url) return first
  for (const { sources, dependsOn, remedy } of orders.slice(1)) {
    const other = registryIn(sources, scope)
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

/** The settings that registry-auth-token looks for credentials in. */
function credentialsFor(registry: URL, orders: NpmrcOrder[]): NpmrcOverride {
  const npmrc: NpmrcOverride = {}
  for (const source of orders.flatMap((order) => order.sources).reverse()) {
    for (const [key, { value, missing }] of source.settings) {
      if (!key.startsWith('//')) continue
      // Half a credential is none: an anonymous request may still work.
      if (missing) delete npmrc[key]
      else npmrc[key] = value
    }
  }

  // An unscoped `_auth` belongs to the default registry as the file that has it knows it, not to
  // one that a more specific file chose. registry-auth-token would offer it to every registry it has
  // nothing better for, which hands the credential to whoever runs them.
  const [{ sources }] = orders
  const owner = sources.findIndex((source) => source.settings.has('_auth'))
  if (owner >= 0) {
    const auth = sources[owner].settings.get('_auth')
    const ownRegistry = registryIn(sources.slice(owner), undefined)
    if (auth && !auth.missing && ownRegistry.url?.href === registry.href) npmrc._auth = auth.value
  }
  return npmrc
}

function resolveTarget(scope: string | undefined, npmConfig: NpmConfig): RegistryTarget | null {
  const { url, issue } = agreedRegistry(scope, npmConfig)
  if (!url) {
    npmConfig.issues.add(issue)
    return null
  }

  let authHeader: string | undefined
  const npmrc = credentialsFor(url, npmConfig.orders)
  const auth = loadAuthToken()(url.href, { recursive: true, npmrc })
  // registry-auth-token stringifies an unset ${ENV_VAR} reference into the
  // literal "undefined". Sending `Bearer undefined` guarantees a 401 where an
  // anonymous request might succeed, so treat it as no credentials.
  if (auth?.token && auth.token !== 'undefined') {
    authHeader = `${auth.type} ${auth.token}`
  }

  return {
    origin: url.origin,
    pathPrefix: url.pathname.replace(/\/$/, ''),
    authHeader,
  }
}

/** Test helper: forget the project directory and memoized resolutions. */
export function clearRegistryTargetCache(): void {
  projectDir = undefined
  projectManager = undefined
  forgetConfig()
}

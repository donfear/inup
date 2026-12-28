import { resolve } from 'node:path'
import npmConf from '@pnpm/npm-conf'
import getAuthToken from 'registry-auth-token'
import getRegistryUrlUntyped from 'registry-auth-token/registry-url'
import { NPM_REGISTRY_URL } from '../config'

// The submodule's .d.ts declares the second parameter as `{ npmrc?: … }`, but the
// implementation consumes the plain npmrc key/value record directly.
const getRegistryUrl = getRegistryUrlUntyped as unknown as (
  scope?: string,
  npmrc?: Record<string, string>
) => string

/**
 * Where to fetch a package's metadata from, resolved from the npm configuration
 * chain (project/workspace/user/global/builtin `.npmrc` files plus `npm_config_*`
 * environment variables) via `@pnpm/npm-conf` and `registry-auth-token`.
 *
 * Resolution is npm's own model: a package's scope selects the registry
 * (`@scope:registry`), falling back to the default `registry` key, falling back
 * to the public registry. Credentials are matched against that registry's URL
 * (`//host/path/:_authToken`, `:username`/`:_password`, legacy `:_auth`), with
 * `${ENV_VAR}` values expanded — so tokens are only ever sent to the registry
 * the npm config binds them to.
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

interface NpmConfig {
  values: NpmrcOverride
  /** The registry an unscoped `_auth` belongs to. */
  legacyAuthRegistry: string | undefined
  /** What the config says that could not be used, for the user to read. */
  issues: string[]
}

/**
 * Stands in for a scope's registry whose address can't be used. The name never resolves (RFC 2606),
 * so the lookup fails instead of telling the public registry the names of private packages.
 */
const UNUSABLE_REGISTRY_URL = 'https://unusable-registry-address.invalid/'

const targetByScope = new Map<string, RegistryTarget>()
let config: NpmConfig | undefined

// The scanned project (`--dir`) whose `.npmrc` applies; unset means the working directory.
let projectDir: string | undefined
let workspaceDir: string | undefined

/**
 * Resolve npm config for the project at `dir` from now on, not the working directory's.
 * `workspace` is the root of the workspace that `dir` is in: its `.npmrc` applies too.
 */
export function useNpmConfigFrom(dir: string, workspace?: string | null): void {
  const project = resolve(dir)
  const root = workspace ? resolve(workspace) : undefined
  if (project === projectDir && root === workspaceDir) return
  projectDir = project
  workspaceDir = root
  forgetConfig()
}

function forgetConfig(): void {
  config = undefined
  targetByScope.clear()
}

/**
 * What the npm config says that could not be used: files, and the addresses of the registries that
 * were needed so far. Never holds a value from the config, which may be a credential.
 */
export function npmConfigIssues(): string[] {
  config ??= loadNpmConfig()
  return [...new Set(config.issues)]
}

export function registryTargetFor(packageName: string, npmrc?: NpmrcOverride): RegistryTarget {
  const scope = scopeOfPackage(packageName)
  if (npmrc) {
    return resolveTarget(scope, { values: npmrc, legacyAuthRegistry: npmrc.registry, issues: [] })
  }
  const cached = targetByScope.get(scope ?? '')
  if (cached) return cached
  config ??= loadNpmConfig()
  const target = resolveTarget(scope, config)
  targetByScope.set(scope ?? '', target)
  return target
}

const UNSET_VARIABLE = /Failed to replace env in config: \\*\$\{([^${}]+)\}/
// The rest of npm-conf's message can quote the value that it could not parse.
const DROPPED_FILE = /^Issue while reading "(.+?)"\. /

/**
 * The npm config chain as npm reads it.
 *
 * npm-conf drops a whole file for one `${VARIABLE}` that is not set, while npm keeps such a value as
 * it is written. Without the rest of the file, a private package would be looked up in the public
 * registry. So the config is loaded again, with every variable found that way standing for itself.
 */
function loadNpmConfig(): NpmConfig {
  const unset = new Set<string>()
  try {
    for (;;) {
      const { config: chain, warnings } = asScannedProject(unset, () =>
        npmConf(workspaceDir ? { 'workspace-prefix': workspaceDir } : {})
      )
      const found = warnings.flatMap((message) => UNSET_VARIABLE.exec(message)?.[1] ?? [])
      if (found.length > 0) {
        for (const name of found) unset.add(name)
        continue
      }

      const values = chain.snapshot as NpmrcOverride
      for (const [key, value] of Object.entries(values)) {
        // Half a credential is none: an anonymous request may still work.
        const isCredential = key.startsWith('//') || key === '_auth'
        if (isCredential && hasUnsetVariable(value)) delete values[key]
      }
      // Each layer inherits from the ones below it, so this is the registry as the file that has
      // `_auth` knows it, not one that a more specific file chose.
      const owner = chain.list.find((layer) => Object.hasOwn(layer, '_auth'))
      return {
        values,
        legacyAuthRegistry: owner?.registry as string | undefined,
        issues: warnings.map(
          (message) =>
            `could not read ${DROPPED_FILE.exec(message)?.[1]}, so its registries and tokens are not used`
        ),
      }
    }
  } catch {
    // Unreadable npm config must never break a run — fall back to the public registry.
    return { values: {}, legacyAuthRegistry: undefined, issues: ['could not read the npm config'] }
  }
}

const hasUnsetVariable = (value: unknown): boolean => /\$\{[^${}]+\}/.test(String(value))

/**
 * Runs a config load with `process.cwd()` reporting the scanned project, and `process.env` the
 * variables in `unset` as references to themselves.
 *
 * @pnpm/npm-conf finds the project `.npmrc` by walking up from `process.cwd()` and takes no
 * directory to start from (its `prefix` option would also move the global config to
 * `<prefix>/etc/npmrc`). inup does not chdir for `--dir`, so without this a scan
 * of another project would use the calling directory's registries and tokens.
 * The load is synchronous, so no other JavaScript sees the swap; a real
 * `process.chdir` would also move the directory under I/O running on other
 * threads, and throws in worker threads.
 */
function asScannedProject<T>(unset: ReadonlySet<string>, load: () => T): T {
  const { cwd, env } = process
  const dir = projectDir
  if (dir !== undefined) process.cwd = () => dir
  // Only a lookup by name sees the stand-ins: listing the variables must not turn one called
  // `npm_config_…` into a setting.
  process.env = new Proxy(env, {
    get: (target, name) =>
      typeof name === 'string' && unset.has(name) ? `\${${name}}` : Reflect.get(target, name),
  })
  try {
    return load()
  } finally {
    process.cwd = cwd
    process.env = env
  }
}

function asUrl(address: string): URL | undefined {
  return hasUnsetVariable(address) || !URL.canParse(address) ? undefined : new URL(address)
}

/** Where packages of `scope` are looked up; notes an address that can't be used in `issues`. */
function registryUrlFor(scope: string | undefined, { values, issues }: NpmConfig): URL {
  const url = asUrl(getRegistryUrl(scope, values))
  if (url) return url
  if (scope && values[`${scope}:registry`]) {
    issues.push(`${scope}:registry is not a usable address, so ${scope} packages are not looked up`)
    return new URL(UNUSABLE_REGISTRY_URL)
  }
  issues.push(`registry is not a usable address, so ${NPM_REGISTRY_URL} is used`)
  return new URL(NPM_REGISTRY_URL)
}

const isSameRegistry = (a: URL | undefined, b: URL): boolean =>
  a?.href.replace(/\/$/, '') === b.href.replace(/\/$/, '')

function resolveTarget(scope: string | undefined, npmConfig: NpmConfig): RegistryTarget {
  const parsed = registryUrlFor(scope, npmConfig)

  // registry-auth-token offers an unscoped `_auth` to every registry it has nothing better for,
  // which would hand the credential to whoever runs them.
  const { _auth, ...npmrc } = npmConfig.values
  const authRegistry = asUrl(npmConfig.legacyAuthRegistry ?? NPM_REGISTRY_URL)
  if (_auth && isSameRegistry(authRegistry, parsed)) npmrc._auth = _auth

  let authHeader: string | undefined
  try {
    const auth = getAuthToken(parsed.href, { recursive: true, npmrc })
    // registry-auth-token stringifies an unset ${ENV_VAR} reference into the
    // literal "undefined". Sending `Bearer undefined` guarantees a 401 where an
    // anonymous request might succeed, so treat it as no credentials.
    if (auth?.token && auth.token !== 'undefined') {
      authHeader = `${auth.type} ${auth.token}`
    }
  } catch {
    // No credentials (or unreadable config) → anonymous requests, matching npm.
  }

  return {
    origin: parsed.origin,
    pathPrefix: parsed.pathname.replace(/\/$/, ''),
    authHeader,
  }
}

/** Test helper: forget the project directory and memoized resolutions. */
export function clearRegistryTargetCache(): void {
  projectDir = undefined
  workspaceDir = undefined
  forgetConfig()
}

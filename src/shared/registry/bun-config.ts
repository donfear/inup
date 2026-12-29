import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { NPM_REGISTRY_URL } from '../config'
import type { ExpandedText } from '../expand-variables'
import { asTable, needTable, needText } from '../fs/io'
import { parseToml } from '../toml'
import {
  basicAuth,
  type Credential,
  ENVIRONMENT,
  filledSetting,
  homeFolders,
  type NpmrcSource,
  readSource,
} from './npmrc'

/** Bun fills in a variable only where it is the whole value: `"$NAME"`. */
function expand(value: string): ExpandedText {
  const name = /^\$(\w+)$/.exec(value)?.[1]
  if (name === undefined) return { value }
  const set = process.env[name]
  return set === undefined ? { value, missing: name } : { value: set }
}

/** What a bunfig.toml has to mention to matter here. */
const parseBunfig = (text: string): Record<string, unknown> | null =>
  /registry|scopes/.test(text) ? asTable(parseToml(text).install) : null

/**
 * The registries of a bunfig.toml: an address, or a table with one and the credentials for it. Bun
 * stops at a setting of the wrong kind.
 */
function bunSource(name: string, install: Record<string, unknown>): NpmrcSource {
  const settings: NpmrcSource['settings'] = new Map()
  const credentials: Credential[] = []
  const scopesOnDefault = new Map<string, boolean>()
  const add = (written: unknown, setting: string, scope?: string) => {
    const isTable = asTable(written) === written
    const entry = isTable ? asTable(written) : { url: written }
    const [url, ...login] = ['url', 'token', 'username', 'password'].map((key) =>
      needText(entry[key] ?? '', name, isTable ? `${key} in ${setting}` : setting)
    )

    const key = scope ? `${scope}:registry` : 'registry'
    if (scope && !url) scopesOnDefault.set(scope, !login.some(Boolean))
    else if (entry.url !== undefined) settings.set(key, filledSetting(url, expand(url)))
    const registry = (settings.get(key) ?? settings.get('registry'))?.value ?? NPM_REGISTRY_URL
    const [token, username, password] = login.map((credential) => {
      const { value, missing } = expand(credential)
      return missing ? '' : value
    })
    if (token) credentials.push({ registry, scope, header: `Bearer ${token}` })
    else if (username && password) {
      credentials.push({ registry, scope, header: basicAuth(`${username}:${password}`) })
    }
  }
  if (install.registry !== undefined) add(install.registry, 'install.registry')
  const scopes = needTable(install.scopes, name, 'install.scopes')
  for (const [written, entry] of Object.entries(scopes)) {
    add(entry, 'an entry of install.scopes', written.replace(/^@?/, '@'))
  }
  return { name, settings, credentials, scopesOnDefault }
}

/** `BUN_CONFIG_REGISTRY`, and the token for the default registry, wherever that is named. */
export function readBunEnvironment(): NpmrcSource {
  const { BUN_CONFIG_REGISTRY: registry, BUN_CONFIG_TOKEN, NPM_CONFIG_TOKEN } = process.env
  const token = BUN_CONFIG_TOKEN || NPM_CONFIG_TOKEN
  return {
    name: ENVIRONMENT,
    settings: new Map(registry ? [['registry', { value: registry }]] : []),
    credentials: token ? [{ header: `Bearer ${token}` }] : [],
  }
}

export const readBunfig = (file: string): NpmrcSource =>
  readSource(file, 'TOML', parseBunfig, bunSource)

/** The same for Bun before 1.4.4. There, a scope without an address never uses the environment's. */
export function asOlderBun(source: NpmrcSource): NpmrcSource {
  const scopes = [...(source.scopesOnDefault?.keys() ?? [])]
  return { ...source, scopesOnDefault: new Map(scopes.map((scope) => [scope, false])) }
}

/** The files of the user that Bun reads. */
export interface BunUserFiles {
  bunfigs: string[]
  npmrcs: string[]
}

/**
 * `$XDG_CONFIG_HOME` is another place for the files of the user. Bun 1.4.4 and newer look there for
 * the .bunfig.toml if it is a full path, and for the .npmrc if there is one. For older versions there
 * is no .bunfig.toml in the home folder as soon as the variable is set, whatever is in it, and before
 * 1.4 no .npmrc, either.
 */
export function bunUserFiles(since: '1.4.4' | '1.4.0' | '0.0.0'): BunUserFiles {
  const { XDG_CONFIG_HOME: written } = process.env
  const xdg = written && isAbsolute(written) ? [written] : []
  const homes = homeFolders()
  const inPlace = (folders: string[], name: string) => folders.map((folder) => join(folder, name))

  const xdgOnly = since === '1.4.4' ? xdg.length > 0 : written !== undefined
  const xdgNpmrcs = inPlace(xdg, '.npmrc')
  const npmrcFromXdg = since === '0.0.0' ? xdgOnly : xdgNpmrcs.some((file) => existsSync(file))
  return {
    bunfigs: inPlace(xdgOnly ? xdg : homes, '.bunfig.toml'),
    npmrcs: npmrcFromXdg ? xdgNpmrcs : inPlace(homes, '.npmrc'),
  }
}

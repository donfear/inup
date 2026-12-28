import { isAbsolute, join } from 'node:path'
import { NPM_REGISTRY_URL } from '../config'
import type { ExpandedText } from '../expand-variables'
import { asTable } from '../fs/io'
import { parseToml } from '../toml'
import {
  basicAuth,
  type Credential,
  ENVIRONMENT,
  homeFolders,
  type NpmrcSource,
  readSource,
} from './npmrc'

/** Bun fills in a variable only where it is the whole value: `"$NAME"`. */
function expand(written: unknown): ExpandedText {
  const value = String(written)
  const name = /^\$(\w+)$/.exec(value)?.[1]
  if (name === undefined) return { value }
  const set = process.env[name]
  return set === undefined ? { value, missing: name } : { value: set }
}

/** What a bunfig.toml has to mention to matter here. */
const parseBunfig = (text: string): Record<string, unknown> | null =>
  /registry|scopes/.test(text) ? asTable(parseToml(text).install) : null

/** The registries of a bunfig.toml: an address, or a table with one and the credentials for it. */
function bunSource(name: string, install: Record<string, unknown>): NpmrcSource {
  const settings: NpmrcSource['settings'] = new Map()
  const credentials: Credential[] = []
  const add = (written: unknown, key: string, scope?: string) => {
    const entry = typeof written === 'object' ? asTable(written) : { url: written }
    if (entry.url !== undefined) settings.set(key, expand(entry.url))
    const registry = (settings.get(key) ?? settings.get('registry'))?.value ?? NPM_REGISTRY_URL
    const [token, username, password] = [entry.token, entry.username, entry.password].map(
      (credential) => {
        const { value, missing } = expand(credential ?? '')
        return missing ? '' : value
      }
    )
    if (token) credentials.push({ registry, scope, header: `Bearer ${token}` })
    else if (username && password) {
      credentials.push({ registry, scope, header: basicAuth(`${username}:${password}`) })
    }
  }
  if (install.registry !== undefined) add(install.registry, 'registry')
  for (const [written, entry] of Object.entries(asTable(install.scopes))) {
    const scope = written.replace(/^@?/, '@')
    add(entry, `${scope}:registry`, scope)
  }
  return { name, settings, credentials }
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

/** The folder that Bun looks for files of the user in before it goes to their home folder. */
const xdgFolder = (): string | undefined => {
  const folder = process.env.XDG_CONFIG_HOME
  return folder && isAbsolute(folder) ? folder : undefined
}

const readBunfig = (file: string): NpmrcSource => readSource(file, 'TOML', parseBunfig, bunSource)

export const readProjectBunfig = (root: string): NpmrcSource =>
  readBunfig(join(root, 'bunfig.toml'))

export function readUserBunfig(): NpmrcSource[] {
  const xdg = xdgFolder()
  return (xdg ? [xdg] : homeFolders()).map((folder) => readBunfig(join(folder, '.bunfig.toml')))
}

/** Bun also reads an `.npmrc` there. */
export function xdgNpmrcFiles(): string[] {
  const xdg = xdgFolder()
  return xdg ? [join(xdg, '.npmrc')] : []
}

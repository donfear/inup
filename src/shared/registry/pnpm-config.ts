import { join } from 'node:path'
import semver from 'semver'
import { asTable, needTable, needText, UnreadableFileError } from '../fs/io'
import { parseYaml } from '../pnpm-catalogs'
import { singleLine } from '../terminal/text'
import {
  type Credential,
  credentialIn,
  ENVIRONMENT,
  environmentSettings,
  filledSetting,
  homeFolders,
  type NpmrcSource,
  npmrcSource,
  readSource,
  type Setting,
  sourceFrom,
  unreadableSource,
} from './npmrc'

/** The key in an `.npmrc` for what pnpm calls `default`, `@` or a scope. */
const keyOf = (scope: string): string =>
  scope === 'default' || scope === '@' ? 'registry' : `${scope}:registry`

/**
 * The registries in a pnpm-workspace.yaml or a config.yaml. pnpm stops at a setting of the wrong
 * kind, and fills in variables in the second only: `read` says what a written address stands for.
 */
export const pnpmSource = (
  name: string,
  data: Record<string, unknown>,
  read: (text: string) => Setting = (value) => ({ value })
): NpmrcSource =>
  sourceFrom(name, () => {
    const settings: NpmrcSource['settings'] = new Map()
    const add = (scope: string, value: unknown, setting: string) => {
      settings.set(keyOf(scope), read(needText(value ?? '', name, setting)))
    }
    const entryName = 'an entry of registries'
    for (const [key, value] of Object.entries(needTable(data.registries, name, 'registries'))) {
      if (!key.includes('://')) {
        add(key, value, entryName)
        continue
      }
      // pnpm 11 also takes them the other way round: `{ 'https://…': { scopes: ['@', '@acme'] } }`.
      const { scopes = [] } = needTable(value, name, entryName)
      if (!Array.isArray(scopes)) {
        throw new UnreadableFileError(name, `scopes in ${entryName} is not a list`)
      }
      for (const scope of scopes) add(String(scope), key, entryName)
    }
    if (data.registry !== undefined) add('default', data.registry, 'registry')
    return { name, settings }
  })

/**
 * `_auth` of pnpm 11: tokens by registry and scope, which also say whom to ask. pnpm stops at
 * anything else in there. An error never quotes an address: it may hold a token.
 */
function pnpmAuthSource(name: string, written: unknown): NpmrcSource {
  return sourceFrom(name, () => {
    const settings: NpmrcSource['settings'] = new Map()
    const credentials: Credential[] = []
    for (const [registry, routes] of Object.entries(needTable(written, name, '_auth'))) {
      if (!/^https?:\/\//i.test(registry) || !URL.canParse(registry)) {
        throw new UnreadableFileError(name, '_auth has a registry that is no web address')
      }
      for (const [scope, entry] of Object.entries(needTable(routes, name, 'an entry of _auth'))) {
        // pnpm passes over what it doesn't know, for the sake of a later version.
        if (!scope.startsWith('@')) continue
        const { authToken } = needTable(entry, name, 'an entry of _auth')
        const token = credentialIn(needText(authToken, name, 'authToken in _auth'))
        settings.set(keyOf(scope), { value: registry })
        if (!token) continue
        const only = scope === '@' ? undefined : scope
        credentials.push({ registry, scope: only, header: `Bearer ${token}` })
      }
    }
    return { name, settings, credentials }
  })
}

/**
 * Since which version pnpm reads what that older ones don't, seen by running them. 11.0.0 begins
 * with `auth.ini`, `npmrcAuthFile` in `config.yaml`, and `pnpm_config_registry` in lower case.
 */
export const PNPM_SINCE = {
  /** Names in upper case, and a variable that names the user's file. */
  upperCase: '11.0.6',
  yamlRegistry: '11.5.3',
  auth: '11.10.0',
  yamlRegistries: '11.11.0',
  /** `PNPM_CONFIG_HOME` as the folder of the global files. */
  configHome: '12.23.0',
}

/** The folders that pnpm may keep its global files in. */
function globalFolders(): string[] {
  const { XDG_CONFIG_HOME, LOCALAPPDATA } = process.env
  if (XDG_CONFIG_HOME) return [join(XDG_CONFIG_HOME, 'pnpm')]
  if (process.platform === 'win32' && LOCALAPPDATA) return [join(LOCALAPPDATA, 'pnpm', 'config')]
  const folder = process.platform === 'darwin' ? ['Library', 'Preferences'] : ['.config']
  return homeFolders().map((home) => join(home, ...folder, 'pnpm'))
}

/** The global `rc` of pnpm up to 10, written like an `.npmrc`. */
export const pnpmRcFiles = (): string[] => globalFolders().map((folder) => join(folder, 'rc'))

/** What a config.yaml has to mention to matter here. */
const MATTERS = /registr|_auth|npmrcAuthFile/

/** A config.yaml, with nothing in it when it can't be read. */
export function readConfigYaml(file: string): NpmrcSource & { data: Record<string, unknown> } {
  let data: Record<string, unknown> = {}
  const source = readSource(
    file,
    'YAML',
    (text) => (MATTERS.test(text) ? asTable(parseYaml(text)) : null),
    (name, parsed) => {
      data = parsed
      return { name, settings: new Map() }
    }
  )
  return { ...source, data }
}

export interface PnpmGlobals {
  /** What the variables say, which beats every file. */
  variables: NpmrcSource[]
  /** The registries in config.yaml. */
  config: NpmrcSource[]
  /** The files auth.ini, which are written like an `.npmrc`. */
  authFiles: string[]
  /** `_auth` in config.yaml, which counts after every file. */
  auth: NpmrcSource[]
  /**
   * The file that takes the place of `~/.npmrc`. Without one it is the one that npm would read.
   * `onlyByVersion`: nothing names it, it is what this version reads instead of that one.
   */
  userFile?: { path: string; shown?: string; fromVariable: boolean; onlyByVersion?: boolean }
}

/**
 * The global files and the `pnpm_config_` variables of pnpm 11 and newer, as the version `since`
 * reads them.
 */
export function readPnpmGlobals(
  since: string,
  readYaml: typeof readConfigYaml = readConfigYaml
): PnpmGlobals {
  const reads = (what: keyof typeof PNPM_SINCE) => semver.gte(since, PNPM_SINCE[what])
  const variable = (prefix: string, name: string): string | undefined =>
    process.env[`${prefix}_config_${name}`] ||
    (reads('upperCase') && process.env[`${prefix.toUpperCase()}_CONFIG_${name.toUpperCase()}`]) ||
    undefined

  const registry = variable('pnpm', 'registry')
  const tokens = Object.entries(environmentSettings('pnpm_config_')).filter(
    ([key, value]) => key.startsWith('//') && value
  )
  const variables = [
    npmrcSource(
      ENVIRONMENT,
      Object.fromEntries(registry ? [...tokens, ['registry', registry]] : tokens)
    ),
  ]
  const json = reads('auth') ? variable('pnpm', '_auth') : undefined
  if (json) {
    const name = 'pnpm_config__auth'
    try {
      variables.push(pnpmAuthSource(name, JSON.parse(json)))
    } catch {
      variables.push(unreadableSource({ file: name, reason: 'it is not valid JSON' }))
    }
  }

  const home = reads('configHome') ? process.env.PNPM_CONFIG_HOME : undefined
  const folders = home ? [home] : globalFolders()
  const yaml = folders.map((folder) => readYaml(join(folder, 'config.yaml')))
  const config = yaml.map((file) => {
    if (file.unreadable) return file
    const { data, name } = file
    const counted = {
      registry: reads('yamlRegistry') ? data.registry : undefined,
      registries: reads('yamlRegistries') ? data.registries : undefined,
    }
    return pnpmSource(name, counted, filledSetting)
  })
  const auth = reads('auth')
    ? yaml
        .filter(({ unreadable }) => !unreadable)
        .map(({ name, data }) => pnpmAuthSource(name, data._auth))
    : []

  const naming = yaml.find(({ data }) => typeof data.npmrcAuthFile === 'string')
  const fromYaml = naming?.data.npmrcAuthFile as string | undefined
  const named = reads('upperCase')
    ? (variable('pnpm', 'npmrc_auth_file') ?? variable('pnpm', 'userconfig'))
    : undefined
  let userFile: PnpmGlobals['userFile']
  if (named) userFile = { path: named, fromVariable: true }
  else if (naming && fromYaml) {
    const { value, written } = filledSetting(fromYaml)
    const shown =
      written === undefined
        ? undefined
        : `the file that npmrcAuthFile=${singleLine(written)} in ${naming.name} names`
    userFile = { path: value, shown, fromVariable: false }
  }
  // Before 11.0.6 pnpm took no file from any variable, `npm_config_userconfig` included.
  else if (!reads('upperCase')) {
    userFile = { path: '~/.npmrc', fromVariable: false, onlyByVersion: true }
  }

  return {
    variables,
    config,
    authFiles: folders.map((folder) => join(folder, 'auth.ini')),
    auth,
    userFile,
  }
}

import { join } from 'node:path'
import { NPM_REGISTRY_URL } from '../config'
import { expandVariables } from '../expand-variables'
import { needTable, needText, UnreadableFileError } from '../fs/io'
import { parseYaml } from '../pnpm-catalogs'
import {
  basicAuth,
  type Credential,
  credentialIn,
  ENVIRONMENT,
  environmentSettings,
  foldersFrom,
  homeFolders,
  type NpmrcSource,
  nodePrefix,
  once,
  readSource,
} from './npmrc'

/** What a .yarnrc.yml has to mention to matter here: most don't, and are not worth parsing. */
const NAMES_REGISTRY = /npm(Registr|Scopes|Auth)/

function parseYarnrcYml(text: string): unknown {
  if (!NAMES_REGISTRY.test(text)) return null
  // As Yarn does it: every value is text, and of a key written twice the last one counts.
  return parseYaml(text, { schema: 'failsafe', uniqueKeys: false })
}

/**
 * Yarn stops at a setting of the wrong kind, and at the merge keys of YAML. With `onConflict`, a file
 * can overrule what other files say about a setting, which inup doesn't follow.
 */
function yarnSource(name: string, data: unknown): NpmrcSource {
  const settings: NpmrcSource['settings'] = new Map()
  const credentials: Credential[] = []
  const scopes = new Set<string>()

  const table = (value: unknown, setting: string): Record<string, unknown> => {
    // A key without a value reads as empty text here.
    const found = needTable(value || undefined, name, setting)
    for (const [key, problem] of [
      ['<<', 'has a merge key'],
      ['onConflict', 'has onConflict in it'],
    ]) {
      if (key in found) throw new UnreadableFileError(name, `${setting} ${problem}`)
    }
    return found
  }
  const text = (value: unknown, setting: string) => needText(value ?? '', name, setting)

  const addCredential = (entry: Record<string, unknown>, registry: string, scope?: string) => {
    const token = credentialIn(text(entry.npmAuthToken, 'npmAuthToken'))
    const ident = credentialIn(text(entry.npmAuthIdent, 'npmAuthIdent'))
    if (token) credentials.push({ registry, scope, header: `Bearer ${token}` })
    else if (ident) credentials.push({ registry, scope, header: basicAuth(ident) })
  }
  const add = (entry: Record<string, unknown>, key: string, scope?: string) => {
    const { npmRegistryServer: server } = entry
    if (server !== undefined) {
      settings.set(key, expandVariables(text(server, 'npmRegistryServer')))
    }
    // Yarn would send a token that stands alone to a registry that another file names. The user can
    // write it for that registry instead, in npmRegistries.
    addCredential(entry, settings.get(key)?.value ?? NPM_REGISTRY_URL, scope)
  }

  const all = table(data, 'it')
  for (const [written, entry] of Object.entries(table(all.npmScopes, 'npmScopes'))) {
    const scope = written.replace(/^@?/, '@')
    scopes.add(scope)
    add(table(entry, 'an entry of npmScopes'), `${scope}:registry`, scope)
  }
  for (const [registry, entry] of Object.entries(table(all.npmRegistries, 'npmRegistries'))) {
    addCredential(table(entry, 'an entry of npmRegistries'), registry)
  }
  add(all, 'registry')
  return { name, settings, credentials, scopes }
}

export const readYarnrcYml = (file: string): NpmrcSource =>
  readSource(file, 'YAML', parseYarnrcYml, yarnSource)

/**
 * Where Yarn 2 and newer find a registry: `YARN_NPM_REGISTRY_SERVER`, then the .yarnrc.yml of the
 * project, of all folders above and of the user. Yarn 4 puts together what several files say about a
 * scope. Before that, the nearest file that has the scope is the only one that counts for it.
 */
export function yarnSources(
  dir: string,
  major: 2 | 4,
  read: (file: string) => NpmrcSource
): NpmrcSource[] {
  const env = environmentSettings('yarn_')
  const server = env['npm-registry-server']
  const token = env['npm-auth-token']
  const ident = env['npm-auth-ident']
  const header = token ? `Bearer ${token}` : ident && basicAuth(ident)
  const environment: NpmrcSource = {
    name: ENVIRONMENT,
    // Other than npm, Yarn takes an empty variable at its word.
    settings: new Map(server === undefined ? [] : [['registry', { value: server }]]),
    credentials: header ? [{ header }] : [],
  }

  const name = env['rc-filename'] || '.yarnrc.yml'
  const files = new Set([
    ...foldersFrom(dir).map((folder) => join(folder, name)),
    ...homeFolders().map((home) => join(home, major === 4 ? '.yarnrc.yml' : name)),
  ])
  const decided = new Set<string>()
  const sources = [...files].map(read).map((source) => {
    if (major === 4) return source
    const settings = new Map([...source.settings].filter(([key]) => !decided.has(key)))
    for (const scope of source.scopes ?? []) decided.add(`${scope}:registry`)
    return { ...source, settings }
  })
  return [environment, ...sources]
}

/** A line of a .yarnrc: a name, maybe in quotes, then the value. */
const YARNRC_LINE = /^([ \t]*)(?:"([^"]*)"|([^\s"#:]+)):?(?:[ \t]+(.*))?$/
const YARNRC_REGISTRY = /^((--)?registry|@.+:registry)$/

function parseYarnrc(text: string): Map<string, string> {
  const settings = new Map<string, string>()
  let inBlock = false
  for (const line of text.split(/\r?\n/)) {
    const [, indent, quoted, bare, written = ''] = YARNRC_LINE.exec(line) ?? []
    const key = quoted ?? bare
    if (key === undefined || (inBlock && indent)) continue
    inBlock = written === ''
    if (!YARNRC_REGISTRY.test(key)) continue
    // Yarn passes over a value without quotes. Whoever wrote it still meant that registry.
    const value = written.startsWith('"')
      ? JSON.parse(/^"(?:[^"\\]|\\.)*"/.exec(written)?.[0] ?? written)
      : written.replace(/\s+#.*$/, '')
    settings.set(key, value)
  }
  return settings
}

const readYarnrc = (file: string): NpmrcSource =>
  readSource(file, 'Yarn config', parseYarnrc, (name, written) => ({
    name,
    settings: new Map([...written].map(([key, value]) => [key, { value }])),
  }))

export interface Yarn1Sources {
  /**
   * `--registry` in a .yarnrc, which Yarn takes as if it stood in the command line. Other than with
   * the settings, the user's one comes first, and the one of the machine last.
   */
  flags: NpmrcSource[]
  /** `YARN_REGISTRY`. */
  variable: NpmrcSource
  /** The files .yarnrc of the project, the user, the machine and the folders above. */
  files: NpmrcSource[]
}

/** What Yarn 1 reads beside the `.npmrc` files. */
export function readYarn1Config(dir: string): Yarn1Sources {
  const [own, ...above] = foldersFrom(dir).map((folder) => join(folder, '.yarnrc'))
  const users = homeFolders().map((home) => join(home, '.yarnrc'))
  const machine = join(process.env.PREFIX || nodePrefix(), 'etc', 'yarnrc')
  const read = once(
    (file): NpmrcSource => ({
      ...readYarnrc(file),
      owner: file === machine || users.includes(file) ? 'user' : 'project',
    })
  )
  const inOrder = (files: string[]) => [...new Set(files)].map(read)

  const naming = (name: string, value?: string): NpmrcSource => ({
    name,
    settings: new Map(value ? [['registry', { value }]] : []),
  })
  return {
    flags: inOrder([...users, own, ...above, machine]).map(({ name, settings }) =>
      naming(name, settings.get('--registry')?.value)
    ),
    variable: naming(ENVIRONMENT, environmentSettings('yarn_').registry),
    files: inOrder([own, ...users, machine, ...above]),
  }
}

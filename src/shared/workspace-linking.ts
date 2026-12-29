import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseIni } from 'ini'
import { readOptionalFile } from './fs/io'
import { usedVersion, yarnVersion } from './package-manager-version'
import { parseYaml } from './pnpm-catalogs'
import { bunUserFiles } from './registry/bun-config'
import {
  environmentSettings,
  foldersFrom,
  homeFolders,
  type NpmrcSource,
  npmrcSource,
  readEnvironment,
  readMachineFiles,
  readSource,
} from './registry/npmrc'
import { parseToml } from './toml'
import type { PackageManager } from './types'
import { findPnpmWorkspace } from './workspace'

/*
 * Whether a package manager takes a member of the workspace from its folder when another one declares
 * it by a version that it has, as in `"@acme/ui": "^1.0.0"`. What each setting does, and in which
 * version, is what the package managers did when they were asked: npm 12, Yarn 1 and 4, Bun 1.5 and
 * pnpm 8 to 12.
 */

type Read = typeof readOptionalFile

/** The setting as it is written, in the first place that has it. */
type Setting = string | boolean | undefined

/** A file that is not there or can't be read sets nothing. */
function settingIn(
  read: Read,
  file: string,
  format: string,
  parse: (text: string) => unknown,
  pick: (data: Record<string, unknown>) => unknown
): Setting {
  try {
    const data = read<Record<string, unknown>>(file, format, parse)
    return data ? (pick(data) as Setting) : undefined
  } catch {
    return undefined
  }
}

const first = (...settings: Setting[]): Setting => settings.find((one) => one !== undefined)

/** Anything but `false` turns linking on: `true`, or `deep` for pnpm. */
const isOn = (setting: Setting): boolean => String(setting) !== 'false'

const LINK = 'link-workspace-packages'

/** An `.npmrc` as far as it matters here: `ini` reads `false` as a value of its own, not as text. */
function readLinkRc(file: string): NpmrcSource {
  return readSource<Record<string, unknown>>(file, 'npm config', parseIni, (name, data) => {
    const text = (value: unknown) => (typeof value === 'boolean' ? String(value) : value)
    const written = Object.entries(data).map(([key, value]) => [key, text(value)])
    return npmrcSource(name, Object.fromEntries(written))
  })
}

function yarnLinks(root: string, read: Read): boolean {
  if (yarnVersion(root, read) === 1) return true
  const files = [...foldersFrom(root), ...homeFolders()].map((folder) =>
    join(folder, '.yarnrc.yml')
  )
  // Yarn reads every value as text.
  const parse = (text: string) => parseYaml(text, { schema: 'failsafe', uniqueKeys: false })
  const written = files.map((file) =>
    settingIn(read, file, 'YAML', parse, (data) => data.enableTransparentWorkspaces)
  )
  return isOn(first(environmentSettings('yarn_')['enable-transparent-workspaces'], ...written))
}

/** A bunfig.toml wins over every `.npmrc`, that of the user as well. */
function bunLinks(root: string, read: Read): boolean {
  const user = bunUserFiles('1.4.4')
  const bunfigs = [join(root, 'bunfig.toml'), ...user.bunfigs].map((file) =>
    settingIn(read, file, 'TOML', parseToml, (data) => {
      const install = data.install as { linkWorkspacePackages?: unknown } | undefined
      return install?.linkWorkspacePackages
    })
  )
  const npmrcs = [join(root, '.npmrc'), ...user.npmrcs].map(
    (file) => readLinkRc(file).settings.get(LINK)?.value
  )
  return isOn(first(...bunfigs, ...npmrcs))
}

/** pnpm keeps the settings of the user in a file of its own, too. */
function pnpmUserRc(): string {
  const { XDG_CONFIG_HOME, LOCALAPPDATA } = process.env
  if (XDG_CONFIG_HOME) return join(XDG_CONFIG_HOME, 'pnpm', 'rc')
  const home = process.env.HOME || homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Preferences', 'pnpm', 'rc')
  if (process.platform === 'win32' && LOCALAPPDATA) {
    return join(LOCALAPPDATA, 'pnpm', 'config', 'rc')
  }
  return join(home, '.config', 'pnpm', 'rc')
}

/** The major versions of pnpm that the project can be installed with, as far as its files tell. */
function pnpmVersions(root: string, read: Read): number[] {
  const declared = usedVersion(root, 'pnpm', read)
  if (declared) return [Number.parseInt(declared, 10)]
  const lockfile = settingIn(
    read,
    join(root, 'pnpm-lock.yaml'),
    'text',
    (text) => ({ format: /^lockfileVersion: ['"]?(\d+)/m.exec(text)?.[1] }),
    (data) => data.format
  )
  if (lockfile === '9') return [9, 10, 11, 12]
  if (lockfile === '6') return [8]
  if (lockfile === '5') return [7]
  return [8, 9, 10, 11, 12]
}

/**
 * pnpm 8 and older link by default and read `.npmrc` files. pnpm 9 reads them too, but links nothing
 * unless told. pnpm 10 takes pnpm-workspace.yaml before everything else, and pnpm 11 reads no
 * `.npmrc` for this any more, and other variables.
 */
function pnpmLinks(root: string, read: Read): boolean | undefined {
  const npmEnv = readEnvironment()
  const npmrc = readLinkRc(join(root, '.npmrc'))
  const machine = readMachineFiles(readLinkRc, npmEnv, npmrc, root, 'pnpm')
  const older = first(
    ...[npmEnv, npmrc, ...machine, readLinkRc(pnpmUserRc())].map(
      (source) => source.settings.get(LINK)?.value
    )
  )
  const yaml = findPnpmWorkspace(root, read)?.settings.linkWorkspacePackages as Setting
  const variable = environmentSettings('pnpm_config_')[LINK]

  const links = pnpmVersions(root, read).map((version) => {
    if (version >= 11) return isOn(first(variable, yaml, false))
    if (version === 10) return isOn(first(yaml, older, false))
    return isOn(first(older, version < 9))
  })
  return links.every((one) => one === links[0]) ? links[0] : undefined
}

/**
 * Whether the workspace in `root` links a member for a version that the member has. Undefined where
 * its files leave that open, which only happens with pnpm.
 *
 * pnpm can take a newer version from the registry all the same, unless `preferWorkspacePackages` is
 * on (docs/guide/faq.md says when). It counts as linked here: inup must not write a range that the
 * member no longer fits, or the registry's copy takes its place where the member is linked today.
 */
export function linksByVersion(
  root: string,
  packageManager: PackageManager,
  read: Read = readOptionalFile
): boolean | undefined {
  if (packageManager === 'yarn') return yarnLinks(root, read)
  if (packageManager === 'bun') return bunLinks(root, read)
  if (packageManager === 'pnpm') return pnpmLinks(root, read)
  return true
}

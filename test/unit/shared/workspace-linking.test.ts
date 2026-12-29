import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PackageManager } from '../../../src/shared/types'
import { linksByVersion } from '../../../src/shared/workspace-linking'
import { isolateNpmConfig } from '../../helpers/isolate-npm-config'

// The user's folder as the system has it, for where HOME says nothing.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(actual.homedir) }
})

/**
 * Whether a member declared by version is linked. Each row is what the package manager did when it
 * was asked, with the same files and variables.
 */

let folder: string
let restoreNpmConfig: () => void

beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-linking-')))
  restoreNpmConfig = isolateNpmConfig(folder)
})

afterEach(() => {
  vi.unstubAllEnvs()
  restoreNpmConfig()
  rmSync(folder, { recursive: true, force: true })
})

const ON = 'link-workspace-packages=true'
const OFF = 'link-workspace-packages=false'
const YAML_ON = 'linkWorkspacePackages: true'
const YAML_OFF = 'linkWorkspacePackages: false'
const BUNFIG_ON = '[install]\nlinkWorkspacePackages = true\n'
const BUNFIG_OFF = '[install]\nlinkWorkspacePackages = false\n'
const NOT_TRANSPARENT = 'enableTransparentWorkspaces: false'

interface Row {
  /** `work/` is the root of the workspace, `home/` the user's folder. */
  files?: Record<string, string>
  env?: Record<string, string>
}

function links(packageManager: PackageManager, version: string, { files = {}, env = {} }: Row) {
  const declared = version ? { packageManager: `${packageManager}@${version}` } : {}
  const all = {
    'work/package.json': JSON.stringify({ workspaces: ['packages/*'], ...declared }),
    ...(packageManager === 'pnpm' && { 'work/pnpm-workspace.yaml': 'packages: [packages/*]\n' }),
    ...files,
  }
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), text)
  }
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
  return linksByVersion(join(folder, 'work'), packageManager)
}

const yaml = (text: string) => ({
  'work/pnpm-workspace.yaml': `packages: [packages/*]\n${text}\n`,
})

describe('npm', () => {
  it('always links', () => {
    expect(links('npm', '12.2.3', { files: { 'work/.npmrc': OFF } })).toBe(true)
  })
})

describe('Yarn', () => {
  it.each<[string, boolean, string, Row]>([
    ['1 always links', true, '1.22.22', { files: { 'work/.yarnrc.yml': NOT_TRANSPARENT } }],
    ['4 links by default', true, '4.19.0', {}],
    ['4 off in the project', false, '4.19.0', { files: { 'work/.yarnrc.yml': NOT_TRANSPARENT } }],
    ['4 off for the user', false, '4.19.0', { files: { 'home/.yarnrc.yml': NOT_TRANSPARENT } }],
    [
      '4 off in a variable',
      false,
      '4.19.0',
      { env: { YARN_ENABLE_TRANSPARENT_WORKSPACES: 'false' } },
    ],
    [
      '4 with the variable over the file',
      true,
      '4.19.0',
      {
        files: { 'work/.yarnrc.yml': NOT_TRANSPARENT },
        env: { YARN_ENABLE_TRANSPARENT_WORKSPACES: 'true' },
      },
    ],
    [
      '4 with the project over the user',
      true,
      '4.19.0',
      {
        files: {
          'work/.yarnrc.yml': 'enableTransparentWorkspaces: true',
          'home/.yarnrc.yml': NOT_TRANSPARENT,
        },
      },
    ],
    ['of no known version, off', false, '', { files: { 'work/.yarnrc.yml': NOT_TRANSPARENT } }],
    ['with a file that can not be read', true, '4.19.0', { files: { 'work/.yarnrc.yml': '\t{' } }],
  ])('%s', (_, expected, version, row) => {
    expect(links('yarn', version, row)).toBe(expected)
  })
})

describe('Bun', () => {
  it.each<[string, boolean, Row]>([
    ['links by default', true, {}],
    [
      'by default with a bunfig.toml that says nothing of installs',
      true,
      { files: { 'work/bunfig.toml': 'telemetry = false\n' } },
    ],
    ['off in bunfig.toml', false, { files: { 'work/bunfig.toml': BUNFIG_OFF } }],
    ['off in .npmrc', false, { files: { 'work/.npmrc': OFF } }],
    ['off in the .bunfig.toml of the user', false, { files: { 'home/.bunfig.toml': BUNFIG_OFF } }],
    ['off in the .npmrc of the user', false, { files: { 'home/.npmrc': OFF } }],
    [
      'bunfig.toml over .npmrc',
      true,
      { files: { 'work/bunfig.toml': BUNFIG_ON, 'work/.npmrc': OFF } },
    ],
    [
      "the user's .bunfig.toml over the project's .npmrc",
      false,
      { files: { 'home/.bunfig.toml': BUNFIG_OFF, 'work/.npmrc': ON } },
    ],
    [
      "the project's bunfig.toml over the user's",
      true,
      { files: { 'work/bunfig.toml': BUNFIG_ON, 'home/.bunfig.toml': BUNFIG_OFF } },
    ],
  ])('%s', (_, expected, row) => {
    expect(links('bun', '1.5.0', row)).toBe(expected)
  })
})

describe('pnpm', () => {
  const env = (value: string) => ({ npm_config_link_workspace_packages: value })
  const own = (value: string) => ({ pnpm_config_link_workspace_packages: value })

  it.each<[string, boolean, string, Row]>([
    ['8 links by default', true, '8.15.9', {}],
    ['8 reads no pnpm-workspace.yaml for it', true, '8.15.9', { files: yaml(YAML_OFF) }],
    ['8 off in .npmrc', false, '8.15.9', { files: { 'work/.npmrc': OFF } }],

    ['9 links nothing by default', false, '9.15.9', {}],
    ['9 on in .npmrc', true, '9.15.9', { files: { 'work/.npmrc': ON } }],
    ['9 on for the user', true, '9.15.9', { files: { 'home/.npmrc': ON } }],
    ['9 on in a variable', true, '9.15.9', { env: env('true') }],
    ['9 reads no pnpm-workspace.yaml for it', false, '9.15.9', { files: yaml(YAML_ON) }],
    [
      '9 with the variable over .npmrc',
      false,
      '9.15.9',
      { env: env('false'), files: { 'work/.npmrc': ON } },
    ],
    [
      "9 with the project's .npmrc over the user's",
      false,
      '9.15.9',
      { files: { 'work/.npmrc': OFF, 'home/.npmrc': ON } },
    ],
    ['9 reads no pnpm_config_ variable', false, '9.15.9', { env: own('true') }],

    ['10 links nothing by default', false, '10.34.10', {}],
    ['10 on in pnpm-workspace.yaml', true, '10.34.10', { files: yaml(YAML_ON) }],
    ['10 deep', true, '10.34.10', { files: yaml('linkWorkspacePackages: deep') }],
    ['10 on in .npmrc', true, '10.34.10', { files: { 'work/.npmrc': ON } }],
    [
      '10 with pnpm-workspace.yaml over .npmrc',
      false,
      '10.34.10',
      { files: { ...yaml(YAML_OFF), 'work/.npmrc': ON } },
    ],
    [
      '10 with pnpm-workspace.yaml over a variable',
      true,
      '10.34.10',
      { files: yaml(YAML_ON), env: env('false') },
    ],

    ['12 links nothing by default', false, '12.31.0', {}],
    ['12 on in pnpm-workspace.yaml', true, '12.31.0', { files: yaml(YAML_ON) }],
    [
      '12 reads no .npmrc for it',
      false,
      '12.31.0',
      { files: { 'work/.npmrc': ON, 'home/.npmrc': ON } },
    ],
    ['11 on in pnpm_config_', true, '11.29.1', { env: own('true') }],
    ['11 reads no npm_config_ variable', false, '11.29.1', { env: env('true') }],
    [
      '12 with the variable over the file',
      false,
      '12.31.0',
      { files: yaml(YAML_ON), env: own('false') },
    ],
  ])('%s', (_, expected, version, row) => {
    expect(links('pnpm', version, row)).toBe(expected)
  })

  it('reads the file that pnpm keeps for the user', () => {
    vi.stubEnv('XDG_CONFIG_HOME', join(folder, 'xdg'))

    expect(links('pnpm', '10.34.10', { files: { 'xdg/pnpm/rc': ON } })).toBe(true)
  })

  it.each([
    ['darwin', 'home/Library/Preferences/pnpm/rc'],
    ['linux', 'home/.config/pnpm/rc'],
    ['win32', 'local/pnpm/config/rc'],
  ])('knows where that file is on %s', (platform, file) => {
    const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform as NodeJS.Platform)

    expect(links('pnpm', '10.34.10', { files: { [file]: ON } })).toBe(true)

    spy.mockRestore()
  })

  it('asks the system for the folder of the user where HOME is not set', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
    vi.stubEnv('HOME', '')
    vi.mocked(homedir).mockReturnValue(join(folder, 'home'))

    expect(links('pnpm', '10.34.10', { files: { 'home/.config/pnpm/rc': ON } })).toBe(true)

    vi.mocked(homedir).mockReset()
    vi.restoreAllMocks()
  })

  const lockfile = (version: string) => ({
    'work/pnpm-lock.yaml': `lockfileVersion: '${version}'\n`,
  })

  it.each<[string, boolean | undefined, Row]>([
    ['nothing says which version', undefined, {}],
    ['a lockfile of pnpm 9 or newer', false, { files: lockfile('9.0') }],
    ['a lockfile of pnpm 8', true, { files: lockfile('6.0') }],
    ['a lockfile of pnpm 7', true, { files: lockfile('5.4') }],
    ['a lockfile without a number', undefined, { files: { 'work/pnpm-lock.yaml': '' } }],
    [
      'a lockfile of pnpm 9 or newer, with .npmrc on',
      undefined,
      { files: { ...lockfile('9.0'), 'work/.npmrc': ON } },
    ],
    // pnpm 9 reads no pnpm-workspace.yaml for it, and writes this lockfile too.
    [
      'a lockfile of pnpm 9 or newer, with pnpm-workspace.yaml on',
      undefined,
      { files: { ...lockfile('9.0'), ...yaml(YAML_ON) } },
    ],
    [
      'all versions agree',
      true,
      { files: { ...yaml(YAML_ON), 'work/.npmrc': ON }, env: own('true') },
    ],
  ])('%s', (_, expected, row) => {
    expect(links('pnpm', '', row)).toBe(expected)
  })
})

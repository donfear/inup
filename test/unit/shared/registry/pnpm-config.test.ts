import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pnpmRcFiles, readPnpmGlobals } from '../../../../src/shared/registry/pnpm-config'

/** Where pnpm's global files are, which the table of private-registry-names.test.ts can't vary. */
describe('the folder of the global files of pnpm', () => {
  const { platform } = process
  const HOME = join('/', 'made', 'up', 'home')

  beforeEach(() => {
    vi.stubEnv('HOME', HOME)
    vi.stubEnv('USERPROFILE', HOME)
    vi.stubEnv('XDG_CONFIG_HOME', undefined)
    vi.stubEnv('LOCALAPPDATA', undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    Object.defineProperty(process, 'platform', { value: platform })
  })

  const on = (system: NodeJS.Platform) =>
    Object.defineProperty(process, 'platform', { value: system })

  it.each<[NodeJS.Platform, string[]]>([
    ['darwin', ['Library', 'Preferences', 'pnpm']],
    ['linux', ['.config', 'pnpm']],
    ['win32', ['.config', 'pnpm']],
  ])('is in the home folder on %s', (system, folder) => {
    on(system)
    expect(pnpmRcFiles()).toContain(join(HOME, ...folder, 'rc'))
  })

  it('is in LOCALAPPDATA on Windows', () => {
    on('win32')
    vi.stubEnv('LOCALAPPDATA', join(HOME, 'local'))
    expect(pnpmRcFiles()).toEqual([join(HOME, 'local', 'pnpm', 'config', 'rc')])
  })

  it('is in XDG_CONFIG_HOME on every system', () => {
    on('win32')
    vi.stubEnv('LOCALAPPDATA', join(HOME, 'local'))
    vi.stubEnv('XDG_CONFIG_HOME', join(HOME, 'xdg'))
    expect(pnpmRcFiles()).toEqual([join(HOME, 'xdg', 'pnpm', 'rc')])
    expect(readPnpmGlobals('12.31.0').authFiles).toEqual([join(HOME, 'xdg', 'pnpm', 'auth.ini')])
  })
})

describe('_auth of pnpm', () => {
  const OURS = 'https://npm.company.example/'

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  /** What `pnpm_config__auth` says to a pnpm of this version, beside the other variables. */
  const fromVariable = (auth: object, version = '12.31.0') => {
    vi.stubEnv('pnpm_config__auth', JSON.stringify(auth))
    return readPnpmGlobals(version).variables.slice(1)
  }

  // An address without a protocol, and one with a protocol that is none.
  it.each(['ftp://npm.company.example/', 'npm.company.example', 'https://[s3cret'])(
    'takes only a web address for a registry, not %s',
    (address) => {
      const [source] = fromVariable({ [address]: { '@': { authToken: 't' } } })
      expect(source.unreadable).toBe('_auth has a registry that is no web address')
    }
  )

  it('names the registry of an empty token, and sends none', () => {
    const [source] = fromVariable({ [OURS]: { '@': { authToken: '' } } })
    expect(source.settings.get('registry')?.value).toBe(OURS)
    expect(source.credentials).toEqual([])
  })

  it('keeps the token of a scope to that scope', () => {
    const [source] = fromVariable({
      [OURS]: { '@': { authToken: 'all' }, '@acme': { authToken: 'ours' } },
    })
    expect(source.credentials).toEqual([
      { registry: OURS, scope: undefined, header: 'Bearer all' },
      { registry: OURS, scope: '@acme', header: 'Bearer ours' },
    ])
  })

  it('is nothing to pnpm before 11.10, neither the variable nor config.yaml', () => {
    const auth = { [OURS]: { '@': { authToken: 't' } } }
    expect(fromVariable(auth, '11.9.0')).toEqual([])
    const config = () => ({ name: 'config.yaml', settings: new Map(), data: { _auth: auth } })
    expect(readPnpmGlobals('11.9.0', config).auth).toEqual([])
    expect(readPnpmGlobals('11.10.0', config).auth).toHaveLength(1)
  })
})

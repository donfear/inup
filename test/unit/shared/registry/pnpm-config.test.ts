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

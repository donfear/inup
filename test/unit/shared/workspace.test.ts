import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PackageManager } from '../../../src/shared/types'
import {
  findListingRoot,
  findPnpmWorkspace,
  findWorkspaceRoot,
  isUnlisted,
} from '../../../src/shared/workspace'

describe('workspace', () => {
  let root: string
  const write = (path: string, content: string | object) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const listing = (path: string, packageManager: PackageManager = 'npm') => {
    const found = findListingRoot(join(root, path), () => packageManager)
    return {
      root: found.root?.slice(root.length + 1),
      unreadable: found.unreadable.map(({ message }) => message.replace(root, '<root>')),
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-workspace-'))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  // Each row was tried with npm 10 and 12, Bun 1.5, pnpm 11 and 12, Yarn 1 and 4. `yes` names those
  // that count the folder as a member.
  const ALL = ['npm', 'bun', 'pnpm', 'yarn 1', 'yarn 4']
  const GLOBS: [globs: string[], dir: string, yes: string[]][] = [
    [['packages/*'], 'packages/app', ALL],
    [['packages/*'], 'examples/app', []],
    [['packages/*'], 'packages/app/fixtures/x', []],
    [['packages/app'], 'packages/app', ALL],
    [['./packages/*'], 'packages/app', ALL],
    [['/packages/*'], 'packages/app', ['npm']],
    [['packages/*/'], 'packages/app', ALL],
    [['{packages,libs}/*'], 'packages/app', ALL],
    [['packages/**'], 'packages/a/b', ALL],
    [['packages/**'], 'packages', ['npm', 'bun', 'pnpm', 'yarn 1']],
    [['*'], '.app', []],
    [['.app'], '.app', ALL],
    [['packages/*', '!packages/app'], 'packages/app', ['yarn 1']],
    [['!packages/app', 'packages/*'], 'packages/app', ['yarn 1']],
    [['packages/*', '!./packages/app'], 'packages/app', ['yarn 1']],
    [['packages/*', '!/packages/app'], 'packages/app', ['bun', 'pnpm', 'yarn 1', 'yarn 4']],
    [['packages/*', '!packages/app/**'], 'packages/app', ['yarn 1']],
    [['packages/**', '!packages/a'], 'packages/a/b', ['npm', 'bun', 'pnpm', 'yarn 1']],
    [['packages/*', '!**/app'], 'packages/app', ['yarn 1']],
    [['packages/*', '!packages/app', 'packages/app'], 'packages/app', ['npm', 'bun', 'yarn 1']],
    [['packages/*', '!packages/app', './packages/app/'], 'packages/app', ['npm', 'bun', 'yarn 1']],
    [['packages/*', '!packages/app', 'packages/*'], 'packages/app', ['yarn 1']],
    [['packages/*', '!packages/app', 'packages/{app,b}'], 'packages/app', ['yarn 1']],
    [['packages/app', '!packages/app', 'packages/*'], 'packages/app', ['bun', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/a', ['npm', 'bun', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/b', ['npm', 'yarn 1']],
    [['packages/**', '!packages/x/**', 'packages/x/*'], 'packages/x/a', ['npm', 'yarn 1']],
    [
      ['packages/*', '!packages/a', '!packages/a/**', 'packages/a'],
      'packages/a',
      ['bun', 'yarn 1'],
    ],
  ]

  it.each(GLOBS)('%j and %s: %j', (globs, dir, yes) => {
    write('w/package.json', { workspaces: globs })
    write('object/package.json', { workspaces: { packages: globs } })
    for (const packageManager of ['npm', 'bun'] as const) {
      const isMember = yes.includes(packageManager)
      expect(listing(join('w', dir), packageManager).root).toBe(isMember ? 'w' : undefined)
      expect(listing(join('object', dir), packageManager).root).toBe(
        isMember ? 'object' : undefined
      )
    }

    const lockfiles = { 'yarn 1': '# yarn lockfile v1\n', 'yarn 4': '__metadata:\n  version: 9\n' }
    for (const [version, lockfile] of Object.entries(lockfiles)) {
      write('w/yarn.lock', lockfile)
      expect(listing(join('w', dir), 'yarn').root).toBe(yes.includes(version) ? 'w' : undefined)
    }

    write('pnpm/pnpm-workspace.yaml', JSON.stringify({ packages: globs }))
    expect(findPnpmWorkspace(join(root, 'pnpm', dir))).toEqual({
      root: join(root, 'pnpm'),
      lists: yes.includes('pnpm'),
    })
  })

  it('takes the nearest package.json that lists the package', () => {
    write('w/package.json', { workspaces: ['**'] })
    write('w/inner/package.json', { workspaces: ['p/*', 1] })

    expect(listing('w/inner/p/app').root).toBe(join('w', 'inner'))
    expect(listing('w/inner/other').root).toBe('w')
    expect(listing('w').root).toBeUndefined()
  })

  it('names the package.json files that cannot be read, up to the one that lists the package', () => {
    write('package.json', '')
    write('w/package.json', { workspaces: ['**'] })
    write('w/a/package.json', '{ "workspaces": [')

    const broken = `could not read ${join('<root>', 'w', 'a', 'package.json')} (it is not valid JSON)`
    expect(listing('w/a/b/c')).toEqual({ root: 'w', unreadable: [broken] })
    // The package's own file says nothing about that.
    expect(listing('w/a')).toEqual({ root: 'w', unreadable: [] })
  })

  it('looks no further than the first pnpm-workspace.yaml, as pnpm does', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["**"]')
    write('w/inner/pnpm-workspace.yaml', 'nodeLinker: hoisted')
    write('empty/pnpm-workspace.yaml', '')

    const inner = { root: join(root, 'w', 'inner'), lists: false }
    expect(findPnpmWorkspace(join(root, 'w', 'inner'))).toEqual(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'inner', 'app'))).toEqual(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'other'))).toEqual({
      root: join(root, 'w'),
      lists: true,
    })
    expect(findPnpmWorkspace(join(root, 'empty', 'app'))?.lists).toBe(false)
  })

  it('does not guess what a broken pnpm-workspace.yaml lists', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["packages/*')
    const file = join(root, 'w', 'pnpm-workspace.yaml')

    expect(findPnpmWorkspace(join(root, 'w', 'packages', 'app'))).toEqual({
      root: join(root, 'w'),
      lists: false,
      unreadable: expect.objectContaining({ file, reason: 'it is not valid YAML' }),
    })
  })

  describe('the workspace a project is installed with', () => {
    const rootOf = (path: string, packageManagerOf: (dir: string) => PackageManager) => {
      const found = findWorkspaceRoot(join(root, path), (dir) =>
        packageManagerOf(dir.slice(root.length + 1))
      )
      return found?.slice(root.length + 1).replaceAll('\\', '/')
    }

    beforeEach(() => {
      root = realpathSync.native(root)
      write('w/pnpm-workspace.yaml', 'packages: [libs/*, both/*]')
      write('w/package.json', { workspaces: ['packages/*', 'both/*'] })
    })

    it('goes by the file that the package manager at the root reads', () => {
      expect(rootOf('w/libs/a', () => 'pnpm')).toBe('w')
      expect(rootOf('w/packages/a', () => 'pnpm')).toBeUndefined()
      expect(rootOf('w/libs/a', () => 'yarn')).toBeUndefined()
      expect(rootOf('w/packages/a', () => 'yarn')).toBe('w')
      expect(rootOf('w/both/a', () => 'bun')).toBe('w')
      // The root itself: pnpm has it in its workspace, the others look for one above it.
      expect(rootOf('w', () => 'pnpm')).toBe('w')
      expect(rootOf('w', () => 'npm')).toBeUndefined()
    })

    it('is the nearer of two', () => {
      write('w/both/site/package.json', { workspaces: ['apps/*'] })
      write('w/both/site/pnpm-workspace.yaml', 'packages: [libs/*]')
      const mixed = (dir: string) => (dir === 'w' ? 'npm' : 'pnpm')
      expect(rootOf('w/both/site/libs/a', mixed)).toBe('w/both/site')
      expect(rootOf('w/both/site', mixed)).toBe('w/both/site')

      write('w/pnpm-workspace.yaml', 'packages: ["**"]')
      rmSync(join(root, 'w', 'both', 'site', 'pnpm-workspace.yaml'))
      const reversed = (dir: string) => (dir === 'w' ? 'pnpm' : 'yarn')
      expect(rootOf('w/both/site/apps/a', reversed)).toBe('w/both/site')
      expect(rootOf('w/both/site/libs/a', reversed)).toBe('w')
    })

    it('leaves a broken pnpm-workspace.yaml to pnpm, and to nobody else', () => {
      write('w/pnpm-workspace.yaml', 'packages: [')
      expect(rootOf('w/tools/x', () => 'pnpm')).toBe('w')
      expect(rootOf('w/tools/x', () => 'npm')).toBeUndefined()
    })

    it('is found for a member that is a link, and for one that a link leads to', () => {
      write('sources/b/package.json', {})
      mkdirSync(join(root, 'w', 'libs', 'a'), { recursive: true })
      symlinkSync(join(root, 'sources', 'b'), join(root, 'w', 'libs', 'b'), 'junction')
      symlinkSync(join(root, 'w', 'libs', 'a'), join(root, 'shortcut'), 'junction')
      expect(rootOf('w/libs/b', () => 'pnpm')).toBe('w')
      expect(rootOf('shortcut', () => 'pnpm')).toBe('w')
    })
  })

  it('tells a project that a workspace leaves out from one that no workspace is around', () => {
    write('npm/package.json', { workspaces: ['packages/*'] })
    write('pnpm/pnpm-workspace.yaml', 'packages: [packages/*]')
    write('pnpm/package.json', { workspaces: ['apps/*'] })
    // A workspace itself, which the one around it may list.
    write('pnpm/packages/site/pnpm-workspace.yaml', 'packages: [libs/*]')
    write('pnpm/docs/pnpm-workspace.yaml', 'packages: [libs/*]')
    write('plain/package.json', {})
    const unlisted = (path: string, packageManager: PackageManager) =>
      isUnlisted(join(root, path), () => packageManager)

    expect(unlisted('npm/packages/a', 'npm')).toBe(false)
    expect(unlisted('npm/templates/a', 'npm')).toBe(true)
    expect(unlisted('npm', 'npm')).toBe(false)
    expect(unlisted('pnpm/packages/site', 'pnpm')).toBe(false)
    expect(unlisted('pnpm/docs', 'pnpm')).toBe(true)
    expect(unlisted('pnpm', 'pnpm')).toBe(false)
    // Each package manager goes by its own list.
    expect(unlisted('pnpm/apps/a', 'pnpm')).toBe(true)
    expect(unlisted('pnpm/apps/a', 'yarn')).toBe(false)
    expect(unlisted('pnpm/packages/a', 'yarn')).toBe(true)
    expect(unlisted('plain/examples/a', 'npm')).toBe(false)
  })

  it('keeps the warning about globs that some versions of Node.js print to itself', () => {
    const { matchesGlob } = posix
    vi.spyOn(posix, 'matchesGlob').mockImplementation((...args) => {
      process.emitWarning('glob is an experimental feature', 'ExperimentalWarning')
      return matchesGlob(...args)
    })
    const emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    write('w/package.json', { workspaces: ['packages/*'] })

    expect(listing('w/packages/app').root).toBe('w')
    expect(posix.matchesGlob).toHaveBeenCalled()
    expect(emitWarning).not.toHaveBeenCalled()
    expect(process.emitWarning).toBe(emitWarning)
  })
})

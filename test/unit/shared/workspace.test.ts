import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PackageManager } from '../../../src/shared/types'
import { findListingRoot, findPnpmWorkspace } from '../../../src/shared/workspace'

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

  // Each row was tried with npm 10 and 12, Bun 1.5, pnpm 11 and 12. `yes` names those that count the
  // folder as a member.
  const ALL = ['npm', 'bun', 'pnpm']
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
    [['packages/**'], 'packages', ALL],
    [['*'], '.app', []],
    [['.app'], '.app', ALL],
    [['packages/*', '!packages/app'], 'packages/app', []],
    [['!packages/app', 'packages/*'], 'packages/app', []],
    [['packages/*', '!./packages/app'], 'packages/app', []],
    [['packages/*', '!/packages/app'], 'packages/app', ['bun', 'pnpm']],
    [['packages/*', '!packages/app/**'], 'packages/app', []],
    [['packages/*', '!**/app'], 'packages/app', []],
    [['packages/*', '!packages/app', 'packages/app'], 'packages/app', ['npm', 'bun']],
    [['packages/*', '!packages/app', './packages/app/'], 'packages/app', ['npm', 'bun']],
    [['packages/*', '!packages/app', 'packages/*'], 'packages/app', []],
    [['packages/*', '!packages/app', 'packages/{app,b}'], 'packages/app', []],
    [['packages/app', '!packages/app', 'packages/*'], 'packages/app', ['bun']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/a', ['npm', 'bun']],
    [['packages/**', '!packages/x/**', 'packages/x/a'], 'packages/x/b', ['npm']],
    [['packages/**', '!packages/x/**', 'packages/x/*'], 'packages/x/a', ['npm']],
    [['packages/*', '!packages/a', '!packages/a/**', 'packages/a'], 'packages/a', ['bun']],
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

    write('pnpm/pnpm-workspace.yaml', JSON.stringify({ packages: globs }))
    expect(findPnpmWorkspace(join(root, 'pnpm', dir))).toEqual({
      root: join(root, 'pnpm'),
      file: join(root, 'pnpm', 'pnpm-workspace.yaml'),
      settings: { packages: globs },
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
    expect(findPnpmWorkspace(join(root, 'w', 'inner'))).toMatchObject(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'inner', 'app'))).toMatchObject(inner)
    expect(findPnpmWorkspace(join(root, 'w', 'other'))).toMatchObject({
      root: join(root, 'w'),
      lists: true,
    })
    expect(findPnpmWorkspace(join(root, 'empty', 'app'))).toMatchObject({
      settings: {},
      lists: false,
    })
  })

  it('does not guess what a broken pnpm-workspace.yaml lists', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["packages/*')
    const file = join(root, 'w', 'pnpm-workspace.yaml')

    expect(findPnpmWorkspace(join(root, 'w', 'packages', 'app'))).toEqual({
      root: join(root, 'w'),
      file,
      settings: {},
      lists: false,
      unreadable: expect.objectContaining({ file, reason: 'it is not valid YAML' }),
    })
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

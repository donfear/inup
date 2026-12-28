import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findDeclaringWorkspace } from '../../../src/shared/workspace'

describe('findDeclaringWorkspace', () => {
  let root: string
  const write = (path: string, content: string | object) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const rootOf = (path: string) => {
    const found = findDeclaringWorkspace(join(root, path))
    return found && { ...found, root: found.root.slice(root.length + 1) }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-workspace-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // Each row was tried with npm 10 and 12, pnpm 11 and 12 and Bun 1.5, and they agree. So does pnpm
  // 10, as far as it can be seen: `pnpm install` does nothing in a project that is not listed.
  const GLOBS: [globs: string[], dir: string, isMember: boolean][] = [
    [['packages/*'], 'packages/app', true],
    [['packages/*'], 'examples/app', false],
    [['packages/*'], 'packages/app/fixtures/x', false],
    [['packages/app'], 'packages/app', true],
    [['./packages/*'], 'packages/app', true],
    [['packages/*/'], 'packages/app', true],
    [['{packages,libs}/*'], 'packages/app', true],
    [['packages/**'], 'packages/a/b', true],
    [['packages/**'], 'packages', true],
    [['*'], '.app', false],
    [['.app'], '.app', true],
    [['packages/*', '!packages/app'], 'packages/app', false],
    [['!packages/app', 'packages/*'], 'packages/app', false],
    [['packages/*', '!./packages/app'], 'packages/app', false],
    [['packages/*', '!packages/app/**'], 'packages/app', false],
    [['packages/*', '!**/app'], 'packages/app', false],
  ]

  it.each(GLOBS)('%j and %s: %s', (globs, dir, isMember) => {
    write('npm/package.json', { workspaces: globs })
    expect(rootOf(join('npm', dir))).toEqual(isMember ? { root: 'npm', pnpm: false } : null)

    write('object/package.json', { workspaces: { packages: globs } })
    expect(rootOf(join('object', dir))).toEqual(isMember ? { root: 'object', pnpm: false } : null)

    write('pnpm/pnpm-workspace.yaml', JSON.stringify({ packages: globs }))
    expect(rootOf(join('pnpm', dir))).toEqual(isMember ? { root: 'pnpm', pnpm: true } : null)
  })

  it('takes the nearest workspace that lists the package', () => {
    write('w/package.json', { workspaces: ['**'] })
    write('w/inner/package.json', { workspaces: ['p/*'] })

    expect(rootOf('w/inner/p/app')).toEqual({ root: join('w', 'inner'), pnpm: false })
    expect(rootOf('w/inner/other')).toEqual({ root: 'w', pnpm: false })
  })

  it('looks no further than the first pnpm-workspace.yaml, as pnpm does', () => {
    write('w/pnpm-workspace.yaml', 'packages: ["**"]')
    write('w/inner/pnpm-workspace.yaml', 'nodeLinker: hoisted')

    expect(rootOf('w/inner')).toBeNull()
    expect(rootOf('w/inner/app')).toBeNull()
    expect(rootOf('w/other')).toEqual({ root: 'w', pnpm: true })
  })

  it('takes the list in package.json where pnpm-workspace.yaml has none', () => {
    write('w/pnpm-workspace.yaml', '')
    write('w/package.json', { workspaces: ['packages/*', 1] })

    expect(rootOf('w/packages/app')).toEqual({ root: 'w', pnpm: false })
  })

  it('does not guess when the file that would tell is broken', () => {
    write('a/pnpm-workspace.yaml', 'packages: ["packages/*')
    expect(() => rootOf('a/packages/app')).toThrow(
      `could not read ${join(root, 'a', 'pnpm-workspace.yaml')} (it is not valid YAML)`
    )
    write('b/package.json', '{ "workspaces": [')
    expect(() => rootOf('b/packages/app')).toThrow(
      `could not read ${join(root, 'b', 'package.json')} (it is not valid JSON)`
    )
    // The package's own files say nothing about that.
    write('c/package.json', '{')
    expect(rootOf('c')).toBeNull()
  })
})

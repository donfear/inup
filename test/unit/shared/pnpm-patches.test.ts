import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InstallPlaces } from '../../../src/shared/install-places'
import { PackageManagerDetector } from '../../../src/shared/package-manager'
import { findBlockingPatch, PnpmPatches } from '../../../src/shared/pnpm-patches'

// A top-level import of yaml would run this factory as soon as pnpm-patches loads. The
// on-demand require() goes around vitest's module graph, so it must never run.
const yamlImports = vi.hoisted(() => ({ count: 0 }))
vi.mock('yaml', async (importOriginal) => {
  yamlImports.count++
  return importOriginal()
})

// Counts the steps up from a folder to the ones above it.
const steps = vi.hoisted(() => ({ count: 0 }))
vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof import('node:path')>()
  const dirname = (folder: string) => {
    steps.count++
    return path.dirname(folder)
  }
  return { ...path, dirname }
})

// The two halves as callers combine them: read the pins, then test a target against them.
class Patches {
  private readonly patches = new PnpmPatches(
    new InstallPlaces(PackageManagerDetector.getInfo('pnpm'))
  )
  findBlockingPatch(dir: string, name: string, version: string): string | null {
    return findBlockingPatch(name, this.patches.pinsFor(dir, name), version)
  }
}

describe('PnpmPatches', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-patches-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const workspace = (yaml: string) => writeFileSync(join(root, 'pnpm-workspace.yaml'), yaml)
  const manifest = (json: unknown) =>
    writeFileSync(join(root, 'package.json'), JSON.stringify(json))

  it('blocks a bump that leaves the version a patch is pinned to', () => {
    workspace('patchedDependencies:\n  next@16.3.5: patches/next@16.3.5.patch\n')
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, 'next', '16.4.0')).toBe('next@16.3.5')
    expect(patches.findBlockingPatch(root, 'next', '16.3.5')).toBeNull()
    expect(patches.findBlockingPatch(root, 'react', '19.0.0')).toBeNull()
  })

  it('reads the pnpm field of package.json, and scoped names', () => {
    manifest({ pnpm: { patchedDependencies: { '@scope/pkg@1.0.0': 'patches/a.patch' } } })
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, '@scope/pkg', '1.0.1')).toBe('@scope/pkg@1.0.0')
  })

  it('takes the patches of the workspace for its members only', () => {
    workspace('packages: [apps/*]\npatchedDependencies:\n  next@16.3.5: patches/next.patch\n')
    const patches = new Patches()
    const project = (path: string, files: Record<string, unknown> = {}) => {
      mkdirSync(join(root, path), { recursive: true })
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(join(root, path, name), JSON.stringify(content))
      }
      return join(root, path)
    }
    expect(patches.findBlockingPatch(project('apps/web'), 'next', '16.4.0')).toBe('next@16.3.5')

    // pnpm installs this one by itself, with the patches it names itself.
    const pnpm = { patchedDependencies: { 'react@19.0.0': 'react.patch' } }
    const example = project('examples/a', { 'package.json': { pnpm } })
    expect(patches.findBlockingPatch(example, 'next', '16.4.0')).toBeNull()
    expect(patches.findBlockingPatch(example, 'react', '19.1.0')).toBe('react@19.0.0')

    // To npm the field of pnpm means nothing.
    const npm = project('examples/b', { 'package.json': { pnpm }, 'package-lock.json': {} })
    expect(patches.findBlockingPatch(npm, 'react', '19.1.0')).toBeNull()
  })

  it('lets a bump through when a range patch still covers the target', () => {
    workspace(
      'patchedDependencies:\n  foo@^2.0.0: patches/foo-2.patch\n  foo@1.0.0: patches/foo-1.patch\n'
    )
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, 'foo', '2.4.0')).toBeNull()
    expect(patches.findBlockingPatch(root, 'foo', '3.0.0')).toBe('foo@^2.0.0')
  })

  it('never blocks on name-only patches or selectors that are not a range', () => {
    workspace(
      'patchedDependencies:\n  bar: patches/bar.patch\n  "@scope/baz": patches/baz.patch\n  qux@not a range: patches/qux.patch\n'
    )
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, 'bar', '9.0.0')).toBeNull()
    expect(patches.findBlockingPatch(root, '@scope/baz', '9.0.0')).toBeNull()
    expect(patches.findBlockingPatch(root, 'qux', '9.0.0')).toBeNull()
  })

  it('treats missing, malformed or patch-free config as no patches', () => {
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, 'next', '16.4.0')).toBeNull()

    workspace('patchedDependencies: [oops\n')
    manifest({ pnpm: { patchedDependencies: ['next@16.3.5'] } })
    expect(new Patches().findBlockingPatch(root, 'next', '16.4.0')).toBeNull()

    workspace('packages:\n  - apps/*\n')
    writeFileSync(join(root, 'package.json'), '{ not json')
    expect(new Patches().findBlockingPatch(root, 'next', '16.4.0')).toBeNull()
  })

  it('requires the yaml library only when there is a pnpm-workspace.yaml to read', () => {
    const nodeRequire = createRequire(import.meta.url)
    const yamlPath = nodeRequire.resolve('yaml')
    delete nodeRequire.cache[yamlPath]

    manifest({ pnpm: { patchedDependencies: { 'next@16.3.5': 'patches/next.patch' } } })
    expect(new Patches().findBlockingPatch(root, 'next', '16.4.0')).toBe('next@16.3.5')
    expect(nodeRequire.cache[yamlPath]).toBeUndefined()

    workspace('patchedDependencies:\n  react@19.0.0: patches/react.patch\n')
    expect(new Patches().findBlockingPatch(root, 'react', '19.1.0')).toBe('react@19.0.0')
    expect(nodeRequire.cache[yamlPath]).toBeDefined()
    expect(yamlImports.count).toBe(0)
  })

  it('asks where a project is installed only for a package with a patch', () => {
    // Finding that out walks the whole repository.
    workspace('patchedDependencies:\n  next@16.3.5: patches/next.patch\n')
    const places = { of: vi.fn(() => []) }
    const patches = new PnpmPatches(places as unknown as InstallPlaces)
    expect(patches.pinsFor(root, 'react')).toBeUndefined()
    expect(places.of).not.toHaveBeenCalled()
    expect(patches.pinsFor(root, 'next')).toBeUndefined()
    expect(places.of).toHaveBeenCalledTimes(1)
  })

  it('takes what the scan found in a package.json instead of reading it again', () => {
    manifest({})
    const patches = new PnpmPatches(new InstallPlaces(PackageManagerDetector.getInfo('pnpm')))
    patches.scanned(root, { pnpm: { patchedDependencies: { 'next@16.3.5': 'next.patch' } } })
    expect(patches.pinsFor(root, 'next')).toEqual(['16.3.5'])

    // And the workspace file beside it is still read.
    workspace('patchedDependencies:\n  react@19.0.0: patches/react.patch\n')
    const none = new PnpmPatches(new InstallPlaces(PackageManagerDetector.getInfo('pnpm')))
    manifest({ pnpm: { patchedDependencies: { 'next@16.3.5': 'next.patch' } } })
    none.scanned(root, {})
    expect(none.pinsFor(root, 'next')).toBeUndefined()
    expect(none.pinsFor(root, 'react')).toEqual(['19.0.0'])
  })

  it('looks through the folders above a package.json once, not once for each dependency', () => {
    workspace('packages: [apps/*]\npatchedDependencies:\n  next@16.3.5: patches/next.patch\n')
    const patches = new Patches()
    const app = join(root, 'apps', 'web')
    expect(patches.findBlockingPatch(app, 'react', '19.0.0')).toBeNull()

    steps.count = 0
    for (let i = 0; i < 100; i++) patches.findBlockingPatch(app, `package-${i}`, '1.0.0')
    expect(steps.count).toBe(0)
  })

  it('reads each directory once', () => {
    workspace('patchedDependencies:\n  next@16.3.5: patches/next.patch\n')
    const patches = new Patches()
    expect(patches.findBlockingPatch(root, 'next', '16.4.0')).toBe('next@16.3.5')
    rmSync(join(root, 'pnpm-workspace.yaml'))
    expect(patches.findBlockingPatch(root, 'next', '16.4.0')).toBe('next@16.3.5')
  })
})

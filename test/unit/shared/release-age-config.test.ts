import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const home = vi.hoisted(() => ({ dir: '' }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => home.dir }
})

import { readPackageManagerReleaseAge } from '../../../src/shared/release-age-config'
import type { PackageManager } from '../../../src/shared/types'

describe('readPackageManagerReleaseAge', () => {
  let root: string
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-release-age-'))
    home.dir = join(root, 'home')
    mkdirSync(join(root, 'repo', 'packages', 'a'), { recursive: true })
    mkdirSync(home.dir)
    warn = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const read = (pm: PackageManager, dir: string | null = 'repo') =>
    readPackageManagerReleaseAge(pm, dir === null ? null : join(root, dir))

  it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)('finds nothing in a bare %s project', (pm) => {
    expect(read(pm)).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  describe('pnpm', () => {
    it('reads minutes and exclusions from the workspace file, from any member', () => {
      write(
        'repo/pnpm-workspace.yaml',
        'minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - webpack@4.47.0 || 5.102.1\n  - "@myorg/*"\n'
      )
      const expected = {
        minutes: 1440,
        exclude: ['webpack@4.47.0 || 5.102.1', '@myorg/*'],
        source: 'pnpm-workspace.yaml',
      }
      expect(read('pnpm')).toEqual(expected)
      expect(read('pnpm', 'repo/packages/a')).toEqual(expected)
    })

    it('has nothing to say about a workspace file that sets none, or that is only a comment', () => {
      write('repo/pnpm-workspace.yaml', 'packages: [a]\n')
      expect(read('pnpm')).toBeNull()
      write('repo/pnpm-workspace.yaml', '# minimumReleaseAge: 1440\n')
      expect(read('pnpm')).toBeNull()
      expect(warn).not.toHaveBeenCalled()
    })

    it('keeps an explicit 0, which turns the cooldown off', () => {
      write('repo/pnpm-workspace.yaml', 'minimumReleaseAge: 0\n')
      expect(read('pnpm')).toMatchObject({ minutes: 0, exclude: [] })
    })

    it('ignores exclusions that are not text', () => {
      write(
        'repo/pnpm-workspace.yaml',
        'minimumReleaseAge: 10\nminimumReleaseAgeExclude: [1, react]\n'
      )
      expect(read('pnpm')?.exclude).toEqual(['react'])
    })
  })

  describe('yarn', () => {
    it.each([
      ['1440', 1440],
      ['"90"', 90],
      ['1w', 10080],
      ['3d', 4320],
      ['1.5h', 90],
      ['30m', 30],
      ['90s', 2],
      ['1ms', 1],
    ])('reads npmMinimalAgeGate: %s as %i minutes', (value, minutes) => {
      write('repo/.yarnrc.yml', `npmMinimalAgeGate: ${value}\n`)
      expect(read('yarn')).toEqual({ minutes, exclude: [], source: '.yarnrc.yml' })
    })

    it('takes exclusions from npmPreapprovedPackages', () => {
      write(
        'repo/.yarnrc.yml',
        'npmMinimalAgeGate: 3d\nnpmPreapprovedPackages: ["@myorg/*", "react@^19.0.0"]\n'
      )
      expect(read('yarn')?.exclude).toEqual(['@myorg/*', 'react@^19.0.0'])
    })

    it('takes the nearest file that sets it, then the one in the home directory', () => {
      write('home/.yarnrc.yml', 'npmMinimalAgeGate: 7d\n')
      expect(read('yarn')).toMatchObject({ minutes: 10080, source: '~/.yarnrc.yml' })
      write('repo/.yarnrc.yml', 'npmMinimalAgeGate: 2d\n')
      write('repo/packages/a/.yarnrc.yml', 'nodeLinker: node-modules\n')
      expect(read('yarn', 'repo/packages/a')).toMatchObject({ minutes: 2880 })
    })
  })

  describe('npm', () => {
    it('reads days, and exclusions given once or many times', () => {
      write(
        'repo/.npmrc',
        [
          '; a comment',
          '# min-release-age=1',
          'registry=https://registry.npmjs.org/',
          'min-release-age = 7',
          'min-release-age-exclude[]=@myorg/*',
          'min-release-age-exclude[]="internal-pkg"',
          'min-release-age-exclude=other',
          'save-exact',
          '',
        ].join('\r\n')
      )
      expect(read('npm')).toEqual({
        minutes: 10080,
        exclude: ['@myorg/*', 'internal-pkg', 'other'],
        source: '.npmrc',
      })
    })

    it('leaves out a wildcard that npm would match against unscoped names only', () => {
      // npm's `*` stops at a slash, inup's does not: exempting @evil/x-config because of
      // `*-config` would let through a release npm itself still refuses.
      write(
        'repo/.npmrc',
        'min-release-age=7\nmin-release-age-exclude[]=*-config\nmin-release-age-exclude[]=eslint-*\n'
      )
      expect(read('npm')?.exclude).toEqual(['eslint-*'])
    })

    it('reads the user file when the project sets none, and it alone for global packages', () => {
      write('home/.npmrc', 'min-release-age=2\n')
      expect(read('npm')).toMatchObject({ minutes: 2880, source: '~/.npmrc' })
      write('repo/.npmrc', 'min-release-age=5\n')
      expect(read('npm')).toMatchObject({ minutes: 7200, source: '.npmrc' })
      expect(read('npm', null)).toMatchObject({ minutes: 2880, source: '~/.npmrc' })
    })

    it('stops at the repository root', () => {
      write('.npmrc', 'min-release-age=9\n')
      mkdirSync(join(root, 'repo', '.git'))
      expect(read('npm', 'repo/packages/a')).toBeNull()
    })
  })

  describe('bun', () => {
    it('reads seconds from [install], rounding up to a whole minute', () => {
      write(
        'repo/bunfig.toml',
        [
          'telemetry = false # minimumReleaseAge = 1',
          '[test]',
          'minimumReleaseAge = 5',
          '[install]',
          'registry = "https://example.com/#fragment"',
          'minimumReleaseAge = 259_201 # three days and a bit',
          'minimumReleaseAgeExcludes = [',
          '  "@types/bun", # ours',
          "  'typescript@5.4.5',",
          ']',
          '[install.scopes]',
          'minimumReleaseAge = 6',
        ].join('\n')
      )
      expect(read('bun')).toEqual({
        minutes: 4321,
        exclude: ['@types/bun', 'typescript@5.4.5'],
        source: 'bunfig.toml',
      })
    })

    it('reads the dotted form and the home file', () => {
      write('home/.bunfig.toml', 'install.minimumReleaseAge = 600\n')
      expect(read('bun')).toEqual({ minutes: 10, exclude: [], source: '~/.bunfig.toml' })
    })
  })

  it.each([
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: soon\n', '"soon"'],
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: -5\n', '-5'],
    ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: 3 days\n', '"3 days"'],
    ['npm', '.npmrc', 'min-release-age=$DAYS\n', '"$DAYS"'],
    ['npm', '.npmrc', 'min-release-age=\n', '""'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = "3d"\n', '"3d"'],
  ] as const)('never drops an unusable %s value in %s silently (%j)', (pm, file, content, got) => {
    write(`repo/${file}`, content)
    expect(read(pm)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain(join(root, 'repo', file))
    expect(message).toContain(`got ${got}`)
  })

  it('warns when a file that mentions the setting cannot be parsed', () => {
    write('repo/pnpm-workspace.yaml', 'minimumReleaseAge: 10\n  bad: [unclosed\n')
    expect(read('pnpm')).toBeNull()
    expect(String(warn.mock.calls[0][0])).toContain('could not read minimumReleaseAge')
  })
})

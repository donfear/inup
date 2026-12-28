import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const home = vi.hoisted(() => ({ dir: '' }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => home.dir }
})

import {
  readInstallReleaseAge,
  readPackageManagerReleaseAge,
} from '../../../src/shared/release-age-config'
import type { PackageManager } from '../../../src/shared/types'

/** `${AGE}` as written in a config file. */
const ref = (variable: string) => `\${${variable}}`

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
    vi.unstubAllEnvs()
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
        excludeSetting: {
          key: 'minimumReleaseAgeExclude',
          file: 'pnpm-workspace.yaml',
          takesVersions: true,
        },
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

    it.each([
      ['"10080"', 10080],
      ['" 10080 "', 10080],
      ['"0x2760"', 10080],
      ['"0"', 0],
      [`${ref('AGE')}`, 720],
      [`"${ref('AGE:-10080')}"`, 720],
      [`"${ref('NOT_SET:-10080')}"`, 10080],
      [`"${ref('NOT_SET-10080')}"`, 10080],
    ])('takes %s, as pnpm does', (value, minutes) => {
      vi.stubEnv('AGE', '720')
      write('repo/pnpm-workspace.yaml', `minimumReleaseAge: ${value}\n`)
      expect(read('pnpm')?.minutes).toBe(minutes)
      expect(warn).not.toHaveBeenCalled()
    })

    it('reads the nearest workspace file only: a nested one is a root of its own', () => {
      write('repo/pnpm-workspace.yaml', 'minimumReleaseAge: 1440\n')
      write('repo/packages/a/pnpm-workspace.yaml', 'packages: ["*"]\n')
      expect(read('pnpm', 'repo/packages/a')).toBeNull()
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
      expect(read('yarn')).toMatchObject({ minutes, exclude: [], source: '.yarnrc.yml' })
    })

    it.each([
      [`"${ref('AGE:-1d')}"`, 720],
      [`${ref('AGE')}`, 720],
      [`"${ref('NOT_SET:-1d')}"`, 1440],
      [`${ref('NOT_SET-1d')}`, 1440],
      [`"${ref('EMPTY:-1d')}"`, 1440],
    ])('takes the variable in %s', (value, minutes) => {
      vi.stubEnv('AGE', '12h')
      vi.stubEnv('EMPTY', '')
      write('repo/.yarnrc.yml', `npmMinimalAgeGate: ${value}\n`)
      expect(read('yarn')?.minutes).toBe(minutes)
      expect(warn).not.toHaveBeenCalled()
    })

    it('takes exclusions from npmPreapprovedPackages', () => {
      write(
        'repo/.yarnrc.yml',
        'npmMinimalAgeGate: 3d\nnpmPreapprovedPackages: ["@myorg/*", "react@^19.0.0"]\n'
      )
      expect(read('yarn')).toMatchObject({
        exclude: ['@myorg/*', 'react@^19.0.0'],
        excludeSetting: { key: 'npmPreapprovedPackages', file: '.yarnrc.yml', takesVersions: true },
      })
      write(
        'repo/.yarnrc.yml',
        `npmMinimalAgeGate: 3d\nnpmPreapprovedPackages: "${ref('NOT_SET:-react')}"\n`
      )
      expect(read('yarn')?.exclude).toEqual(['react'])
    })

    it('leaves out a wildcard that inup would match across the slash of a scope', () => {
      // Yarn's `*-config` is for unscoped packages, and its `@my*` for none at all.
      write(
        'repo/.yarnrc.yml',
        'npmMinimalAgeGate: 3d\nnpmPreapprovedPackages: ["*-config", "?x", "*@^1.0.0", "@my*", "@my*/ui", "eslint-*"]\n'
      )
      expect(read('yarn')?.exclude).toEqual(['@my*/ui', 'eslint-*'])
    })

    it('adds up the lists of all files, and takes the nearest age', () => {
      write('home/.yarnrc.yml', 'npmMinimalAgeGate: 7d\nnpmPreapprovedPackages: [from-home]\n')
      write('repo/.yarnrc.yml', 'npmPreapprovedPackages: [from-repo]\n')
      expect(read('yarn')).toMatchObject({
        minutes: 10080,
        exclude: ['from-repo', 'from-home'],
        source: '~/.yarnrc.yml',
        excludeSetting: { file: '.yarnrc.yml' },
      })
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
        excludeSetting: { key: 'min-release-age-exclude', file: '.npmrc', takesVersions: false },
      })
    })

    it.each([
      ['7 # one week', 10080],
      ['7 ; one week', 10080],
      ['7# one week', 10080],
      ['"7"', 10080],
      ["'7'", 10080],
      ['0.5', 720],
      ['0', 0],
      [`${ref('AGE')}`, 4320],
    ])('takes min-release-age=%s, as npm does', (value, minutes) => {
      vi.stubEnv('AGE', '3')
      write('repo/.npmrc', `min-release-age=${value}\n`)
      expect(read('npm')?.minutes).toBe(minutes)
      expect(warn).not.toHaveBeenCalled()
    })

    it('takes the last line that sets it, and none below a [section]', () => {
      write('repo/.npmrc', 'min-release-age=1\nmin-release-age=2\n[other]\nmin-release-age=3\n')
      expect(read('npm')?.minutes).toBe(2880)
    })

    it('splits a list at commas, and lets a repeated key without [] replace it', () => {
      write(
        'repo/.npmrc',
        `min-release-age=7\nmin-release-age-exclude=gone\nmin-release-age-exclude="a, b,${ref('NAME')}"\n`
      )
      vi.stubEnv('NAME', 'c')
      expect(read('npm')?.exclude).toEqual(['a', 'b', 'c'])
      write(
        'repo/.npmrc',
        'min-release-age=7\nmin-release-age-exclude[]=a,b\nmin-release-age-exclude[]=c\n'
      )
      expect(read('npm')?.exclude).toEqual(['a', 'b', 'c'])
    })

    it('takes the age and the list from different files, each from the nearest that has it', () => {
      write('home/.npmrc', 'min-release-age=7\nmin-release-age-exclude=from-home\n')
      expect(read('npm')).toMatchObject({
        exclude: ['from-home'],
        excludeSetting: { file: '~/.npmrc' },
      })
      write('repo/.npmrc', 'min-release-age-exclude=from-repo\n')
      expect(read('npm')).toMatchObject({
        minutes: 10080,
        exclude: ['from-repo'],
        source: '~/.npmrc',
        excludeSetting: { file: '.npmrc' },
      })
      write('repo/.npmrc', 'min-release-age=0\n')
      expect(read('npm')).toMatchObject({ minutes: 0, exclude: ['from-home'], source: '.npmrc' })
    })

    it('leaves out a wildcard that npm would match against unscoped names only', () => {
      // npm's `*` stops at a slash, inup's does not: exempting @evil/x-config because of
      // `*-config` would let through a release npm itself still refuses.
      write(
        'repo/.npmrc',
        'min-release-age=7\nmin-release-age-exclude=*-config,eslint-*,@my*,@my*/ui,@myorg/*\n'
      )
      expect(read('npm')?.exclude).toEqual(['eslint-*', '@my*/ui', '@myorg/*'])
    })

    it('leaves out an entry with a version, which matches nothing in npm', () => {
      write(
        'repo/.npmrc',
        'min-release-age=7\nmin-release-age-exclude=react@19.0.1,@myorg/ui@1.0.0,@myorg/x\n'
      )
      expect(read('npm')?.exclude).toEqual(['@myorg/x'])
    })

    it('reads the user file when the project sets none, and it alone for global packages', () => {
      write('home/.npmrc', 'min-release-age=2\n')
      expect(read('npm')).toMatchObject({ minutes: 2880, source: '~/.npmrc' })
      write('repo/.npmrc', 'min-release-age=5\n')
      expect(read('npm')).toMatchObject({ minutes: 7200, source: '.npmrc' })
      expect(read('npm', null)).toMatchObject({ minutes: 2880, source: '~/.npmrc' })
    })

    it('calls the user file that, also for a project without a repository below it', () => {
      write('home/.npmrc', 'min-release-age=2\nmin-release-age-exclude=a\n')
      mkdirSync(join(root, 'home', 'project'))
      expect(read('npm', 'home/project')).toMatchObject({
        source: '~/.npmrc',
        excludeSetting: { file: '~/.npmrc' },
      })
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
        excludeSetting: {
          key: 'minimumReleaseAgeExcludes',
          file: 'bunfig.toml',
          takesVersions: true,
        },
      })
    })

    it.each([
      ['"7d"', 10080],
      ["'3d'", 4320],
      ['"7 days"', 10080],
      ['"2 weeks"', 20160],
      ['"1w"', 10080],
      ['"1.5 hours"', 90],
      ['".5d"', 720],
      ['"5.h"', 300],
      ['"12hrs"', 720],
      ['"90 secs"', 2],
      ['"30 min"', 30],
      ['"604800"', 10080],
      ['604800.0', 10080],
      ['1e6', 16667],
      ['0x93A80', 10080],
      ['+604_800', 10080],
      ['0', 0],
    ])('takes minimumReleaseAge = %s, as Bun does', (value, minutes) => {
      write('repo/bunfig.toml', `[install]\nminimumReleaseAge = ${value} # comment\n`)
      expect(read('bun')?.minutes).toBe(minutes)
      expect(warn).not.toHaveBeenCalled()
    })

    it('leaves out globs and ranges, which Bun does not take', () => {
      write(
        'repo/bunfig.toml',
        '[install]\nminimumReleaseAge = "7d"\nminimumReleaseAgeExcludes = ["@myorg/*", "a", "@myorg/b", "c@1.0.0 || 1.0.1", "d@^1.0.0", "e@1.0", "f@", "g@1.0.0 || ^2.0.0"]\n'
      )
      expect(read('bun')?.exclude).toEqual(['a', '@myorg/b', 'c@1.0.0 || 1.0.1'])
    })

    it('takes the list in the home directory unless the project has one that is not empty', () => {
      write(
        'home/.bunfig.toml',
        '[install]\nminimumReleaseAge = "7d"\nminimumReleaseAgeExcludes = ["from-home"]\n'
      )
      write('repo/bunfig.toml', '[install]\nminimumReleaseAgeExcludes = []\n')
      expect(read('bun')).toMatchObject({ minutes: 10080, exclude: ['from-home'] })
      write('repo/bunfig.toml', '[install]\nminimumReleaseAgeExcludes = ["from-repo"]\n')
      expect(read('bun')).toMatchObject({ minutes: 10080, exclude: ['from-repo'] })
    })

    it('reads the dotted form and the home file', () => {
      write('home/.bunfig.toml', 'install.minimumReleaseAge = 600\n')
      expect(read('bun')).toMatchObject({ minutes: 10, exclude: [], source: '~/.bunfig.toml' })
    })
  })

  it.each([
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: soon\n', '"soon"'],
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: -5\n', '-5'],
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: ""\n', '""'],
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: 7d\n', '"7d"'],
    [
      'pnpm',
      'pnpm-workspace.yaml',
      `minimumReleaseAge: ${ref('NOT_SET')}\n`,
      `"${ref('NOT_SET')}"`,
    ],
    ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: 3 days\n', '"3 days"'],
    ['yarn', '.yarnrc.yml', `npmMinimalAgeGate: ${ref('NOT_SET')}\n`, `"${ref('NOT_SET')}"`],
    ['npm', '.npmrc', 'min-release-age=$DAYS\n', '"$DAYS"'],
    ['npm', '.npmrc', `min-release-age=${ref('NOT_SET')}\n`, `"${ref('NOT_SET')}"`],
    ['npm', '.npmrc', `min-release-age=${ref('NOT_SET:-7')}\n`, `"${ref('NOT_SET:-7')}"`],
    ['npm', '.npmrc', 'min-release-age=7d\n', '"7d"'],
    ['npm', '.npmrc', 'min-release-age\n', '"true"'],
    ['npm', '.npmrc', 'min-release-age=\n', '""'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = "3D"\n', '"3D"'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = "soon"\n', '"soon"'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = "7d "\n', '"7d "'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = ""\n', '""'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = true\n', '"true"'],
    ['bun', 'bunfig.toml', '[install.minimumReleaseAge]\ndays = 7\n', '{"days":7}'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = [604800]\n', '[604800]'],
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: [10080]\n', '[10080]'],
    ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: { days: 7 }\n', '{"days":7}'],
  ] as const)('never drops an unusable %s value in %s silently (%j)', (pm, file, content, got) => {
    write(`repo/${file}`, content)
    expect(read(pm)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain(join(root, 'repo', file))
    expect(message).toContain(`got ${got}`)
  })

  it.each([
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: 4320\n'],
    ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: 3d\n'],
    ['npm', '.npmrc', 'min-release-age=3\n'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = "3d"\n'],
  ] as const)('reads a %s file that starts with a BOM and a comment', (pm, file, text) => {
    write(`repo/${file}`, `\uFEFF# ours\n${text}`)
    expect(read(pm)?.minutes).toBe(4320)
    expect(warn).not.toHaveBeenCalled()
  })

  it('says so when a file is not UTF-8, and passes over a folder', () => {
    write('repo/bunfig.toml', '[install]\0\nminimumReleaseAge = "3d"\n')
    expect(read('bun')).toBeNull()
    expect(String(warn.mock.calls[0][0])).toContain(
      `could not read minimumReleaseAge from ${join(root, 'repo', 'bunfig.toml')}: it is not UTF-8 text`
    )

    write('repo/.yarnrc.yml/file', '')
    expect(read('yarn')).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('warns when a file that mentions the setting cannot be parsed', () => {
    write('repo/pnpm-workspace.yaml', 'minimumReleaseAge: 10\n  bad: [unclosed\n')
    expect(read('pnpm')).toBeNull()
    expect(String(warn.mock.calls[0][0])).toContain('could not read minimumReleaseAge')
  })

  it.each([
    ['pnpm', 'pnpm-workspace.yaml', 'minimumReleaseAge: 10\ntoken: "s3cret\n', 'line'],
    ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: 3d\nnpmAuthToken: *s3cret\n', 'it'],
    ['bun', 'bunfig.toml', '[install]\nminimumReleaseAge = 1\ntoken = "s3cret\n', 'line 3'],
  ] as const)(
    'does not quote a broken %s file, which may hold a token',
    (pm, file, text, where) => {
      write(`repo/${file}`, text)
      expect(read(pm)).toBeNull()
      const message = String(warn.mock.calls[0][0])
      expect(message).toMatch(new RegExp(`: ${where}.* is not valid (YAML|TOML)`))
      expect(message).not.toContain('s3cret')
    }
  )

  it('names what the file says, not what a variable holds: it may be a secret', () => {
    vi.stubEnv('TOKEN', 'hunter2')
    write('repo/.npmrc', `min-release-age=${ref('TOKEN')}\n`)
    expect(read('npm')).toBeNull()
    expect(String(warn.mock.calls[0][0])).toContain(`got "${ref('TOKEN')}"`)
    expect(String(warn.mock.calls[0][0])).not.toContain('hunter2')
  })

  it.each([
    ['pnpm', 'pnpm-workspace.yaml'],
    ['yarn', '.yarnrc.yml'],
  ] as const)('says nothing about a broken %s file that does not mention it', (pm, file) => {
    write(`repo/${file}`, 'packages: [a\n  bad: [unclosed\n')
    expect(read(pm)).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it('goes on to the next file after a value it cannot use', () => {
    write('home/.npmrc', 'min-release-age=7\n')
    write('repo/.npmrc', 'min-release-age=soon\n')
    expect(read('npm')).toMatchObject({ minutes: 10080, source: '~/.npmrc' })
    expect(warn).toHaveBeenCalledTimes(1)
  })

  describe('in a member of a workspace', () => {
    // inup installs at the root, where no package manager looks at a member's file. npm and Bun
    // ignore it in the member as well.
    it.each([
      ['npm', '.npmrc', 'min-release-age=2\n', 'min-release-age=0\n'],
      ['yarn', '.yarnrc.yml', 'npmMinimalAgeGate: 2d\n', 'npmMinimalAgeGate: 0\n'],
      [
        'bun',
        'bunfig.toml',
        '[install]\nminimumReleaseAge = "2d"\n',
        '[install]\nminimumReleaseAge = 0\n',
      ],
    ] as const)("reads the root's %s config, not the member's", (pm, file, two, zero) => {
      write('repo/package.json', '{ "workspaces": ["packages/*"] }')
      write(`repo/${file}`, two)
      write(`repo/packages/a/${file}`, zero)
      expect(read(pm, 'repo/packages/a')).toMatchObject({ minutes: 2880, source: file })
    })

    it("reads the project's own file when the workspace file above can't be read", () => {
      write('repo/package.json', '{ "workspaces": [')
      write('repo/packages/a/.npmrc', 'min-release-age=2\n')
      expect(read('npm', 'repo/packages/a')).toMatchObject({ minutes: 2880 })
      expect(warn).not.toHaveBeenCalled()
    })
  })
})

describe('readInstallReleaseAge', () => {
  let root: string
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-install-age-'))
    home.dir = join(root, 'home')
    mkdirSync(join(root, 'member'))
    warn = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  const write = (path: string, content: string) => writeFileSync(join(root, path), content)
  const yarnProject = (packageManager: string) =>
    write('package.json', JSON.stringify({ packageManager, workspaces: ['member'] }))

  it('reads what the package manager is configured with', () => {
    write('.npmrc', 'min-release-age=7\nmin-release-age-exclude=react\n')
    expect(readInstallReleaseAge('npm', root)).toMatchObject({
      minutes: 10080,
      exclude: ['react'],
      excludeSetting: { key: 'min-release-age-exclude', file: '.npmrc' },
    })
    expect(readInstallReleaseAge('pnpm', root)).toBeNull()
  })

  it('does not warn: the cooldown in effect is set somewhere else', () => {
    write('.npmrc', 'min-release-age=soon\n')
    expect(readInstallReleaseAge('npm', root)).toBeNull()
    write('pnpm-workspace.yaml', 'minimumReleaseAge: 10\n  bad: [unclosed\n')
    expect(readInstallReleaseAge('pnpm', root)).toBeNull()
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([
    ['yarn@4.15.0', 1440],
    ['yarn@4.19.0+sha512.abc', 1440],
    ['yarn@5.0.0', 1440],
    ['yarn@4.14.1', undefined],
    ['yarn@4', undefined],
    ['yarn@stable', undefined],
    ['pnpm@12.0.0', undefined],
  ])("knows Yarn's built-in day from %s", (packageManager, minutes) => {
    yarnProject(packageManager)
    for (const dir of [root, join(root, 'member')]) {
      expect(readInstallReleaseAge('yarn', dir)?.minutes).toBe(minutes)
    }
  })

  it('names where to exempt a package from the built-in day, and what already is', () => {
    yarnProject('yarn@4.19.0')
    const key = 'npmPreapprovedPackages'
    expect(readInstallReleaseAge('yarn', root)).toMatchObject({
      exclude: [],
      excludeSetting: { key, file: '.yarnrc.yml', takesVersions: true },
    })
    write('.yarnrc.yml', 'npmPreapprovedPackages: [react]\n')
    expect(readInstallReleaseAge('yarn', root)?.exclude).toEqual(['react'])
  })

  it('takes what is configured over the built-in day, also a 0', () => {
    yarnProject('yarn@4.19.0')
    write('.yarnrc.yml', 'npmMinimalAgeGate: 0\n')
    expect(readInstallReleaseAge('yarn', root)?.minutes).toBe(0)
    write('.yarnrc.yml', 'npmMinimalAgeGate: 3d\n')
    expect(readInstallReleaseAge('yarn', root)?.minutes).toBe(4320)
  })

  it('knows no built-in day for global packages or another package manager', () => {
    yarnProject('yarn@4.19.0')
    expect(readInstallReleaseAge('yarn', null)).toBeNull()
    expect(readInstallReleaseAge('npm', root)).toBeNull()
  })
})

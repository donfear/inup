import { realpathSync, rmSync } from 'node:fs'
import { delimiter, join, relative, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpgradeRunner } from '../../src/app/upgrade-runner'
import { PackageDetector } from '../../src/features/upgrade/package-detector'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { WorkspaceMembers } from '../../src/shared/workspace-members'
import { createCliProject } from '../helpers/cli-project'
import { installFakeStdin } from '../helpers/fake-stdin'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { captureStdout } from '../helpers/terminal-capture'

/**
 * A workspace of npm and Yarn 1 has no `workspace:`: its members depend on each other by version, and
 * the package manager links them. Somebody else has published a newer `ui` on the registry. Writing
 * that version would swap the code of the project for a stranger's.
 */

vi.mock('../../src/shared/config/user-config', () => ({
  configManager: {
    getTheme: vi.fn(() => null),
    setTheme: vi.fn(),
    getFilters: vi.fn(() => null),
    setFilters: vi.fn(),
    getNetworkProfile: vi.fn(() => null),
    setNetworkProfile: vi.fn(),
  },
}))

const SLOW = 60_000
const APP = `{
  "name": "app",
  "dependencies": { "ui": "^1.0.0", "chalk": "^4.0.0" }
}
`

let cli: Awaited<ReturnType<typeof createCliProject>>

beforeAll(async () => {
  cli = await createCliProject(
    {
      ui: { '1.9.0': {}, '1.0.0': {} },
      chalk: { '4.1.0': {}, '4.0.0': {} },
    },
    // Of the stranger's `ui` on the registry, not of the project's.
    { ui: [{ ghsa: 'GHSA-made-up', severity: 'high', ranges: { 1: '<1.9.0' } }] }
  )
  setEtagCacheEnabled(false)
}, SLOW)

afterAll(async () => {
  setEtagCacheEnabled(true)
  await cli.close()
})

beforeEach(() => {
  cli.reset({
    'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
    'packages/ui/package.json': { name: 'ui', version: '1.0.0' },
    'packages/app/package.json': APP,
  })
})

const expectOnlyChalkWritten = () =>
  expect(cli.read('packages/app/package.json')).toBe(APP.replace('^4.0.0', '^4.1.0'))

describe('a dependency on a member of the workspace, by version', () => {
  it.each([
    [['--apply'], '.'],
    [['--json', '--apply'], '.'],
    [['--apply', '--target', 'latest'], '.'],
    [['--apply'], 'packages/app'],
  ])(
    'is left as it is by %s, started in %s',
    async (args, cwd) => {
      const { exitCode } = await cli.inup(args, { cwd })

      expect(exitCode).toBe(0)
      expectOnlyChalkWritten()
    },
    SLOW
  )

  it(
    'is left as it is when the member is not scanned',
    async () => {
      await cli.inup(['--apply', '--exclude', 'packages/ui'])

      expectOnlyChalkWritten()
    },
    SLOW
  )

  it(
    'is not in the report, and nobody is asked about it',
    async () => {
      const { stdout, stderr, asked } = await cli.inup(['--json'])

      const { outdated, failed } = JSON.parse(stdout)
      expect(outdated.map((entry: { name: string }) => entry.name)).toEqual(['chalk'])
      expect(failed).toEqual([])
      expect(asked.join()).not.toContain('"ui"')
      expect(stderr).not.toContain('ui')
    },
    SLOW
  )

  it(
    'says that a version which the member does not have comes from the registry',
    async () => {
      cli.write('packages/ui/package.json', { name: 'ui', version: '2.0.0' })

      const { stdout, stderr } = await cli.inup(['--json'])

      expect(JSON.parse(stdout).outdated).toHaveLength(2)
      expect(stderr).toContain('`ui` ^1.0.0 in packages/app')
      expect(stderr).toContain('packages/ui is 2.0.0')
    },
    SLOW
  )

  it(
    'says nothing of a peer range that the member does not fit, but looks it up',
    async () => {
      cli.write('packages/ui/package.json', { name: 'ui', version: '2.0.0' })
      cli.write('packages/app/package.json', {
        name: 'app',
        peerDependencies: { ui: '^1.0.0' },
      })

      const { stdout, stderr } = await cli.inup(['--json'])

      const { outdated } = JSON.parse(stdout)
      expect(outdated.map((entry: { name: string }) => entry.name)).toEqual(['ui'])
      expect(stderr).not.toContain('`ui`')
    },
    SLOW
  )

  it(
    'looks a private member up for a version that it does not have, and says so',
    async () => {
      cli.write('packages/ui/package.json', { name: 'ui', version: '0.0.0', private: true })

      const { stdout, stderr, exitCode } = await cli.inup(['--check'])

      expect(exitCode).toBe(1)
      expect(stdout).toContain('1.9.0')
      expect(stderr).toContain('packages/ui is 0.0.0')
    },
    SLOW
  )

  it(
    'is left as it is where npm gives a package itself for its own name',
    async () => {
      const own = `{"name":"ui","version":"1.0.0","devDependencies":{"ui":"^1.0.0"}}`
      cli.write('packages/ui/package.json', own)

      await cli.inup(['--apply'])

      expect(cli.read('packages/ui/package.json')).toBe(own)
      expectOnlyChalkWritten()
    },
    SLOW
  )

  it(
    'is looked up where the package declares its own name, without a word about it',
    async () => {
      cli.write('packages/app/package.json', { name: 'app' })
      cli.write('packages/ui/package.json', {
        name: 'ui',
        version: '0.0.0',
        private: true,
        devDependencies: { ui: '^1.0.0' },
      })

      const { stdout, stderr } = await cli.inup(['--json'])

      const { outdated } = JSON.parse(stdout)
      expect(outdated.map((entry: { name: string }) => entry.name)).toEqual(['ui'])
      expect(stderr).not.toContain('`ui`')
    },
    SLOW
  )

  it(
    'says why a private member that is not linked was not looked up',
    async () => {
      cli.write('package.json', { name: 'root', private: true, packageManager: 'pnpm@12.31.0' })
      cli.write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
      cli.write('packages/ui/package.json', { name: 'ui', version: '1.0.0', private: true })

      const { stdout, stderr, exitCode } = await cli.inup(['--check'])

      expect(exitCode).toBe(2)
      expect(stderr).toContain('`ui` ^1.0.0 in packages/app')
      expect(stderr).toContain('private')
      expect(stdout).not.toContain('1.9.0')
    },
    SLOW
  )

  it(
    'is still listed as not checked where the registry has no package of that name',
    async () => {
      cli.reset({
        'package.json': { name: 'top' },
        'other/package.json': { name: 'other', dependencies: { gone: '^1.0.0' } },
        'sub/package.json': { name: 'sub', private: true, packageManager: 'pnpm@12.31.0' },
        'sub/pnpm-workspace.yaml': 'packages: [packages/*]\n',
        'sub/packages/gone/package.json': { name: 'gone', version: '1.0.0', private: true },
        'sub/packages/app/package.json': { name: 'app', dependencies: { gone: '^1.0.0' } },
      })
      cli.write('other/.npmrc', `registry=${cli.registry}/\n`)
      cli.write('sub/.npmrc', `registry=${cli.registry}/\n`)

      const { stdout, exitCode } = await cli.inup(['--check'])
      const report = JSON.parse((await cli.inup(['--json'])).stdout)

      expect(exitCode).toBe(2)
      expect(stdout).toContain('1 package(s) could not be checked')
      expect(
        report.failed.map((entry: { packageJsonPath: string }) =>
          relative(realpathSync(cli.root), entry.packageJsonPath).split(sep).join('/')
        )
      ).toEqual(['sub/packages/app/package.json'])
    },
    SLOW
  )

  it(
    'is left to the registry where the workspace with that name is above the repository',
    async () => {
      const outside = (path: string) => join(cli.dir, path)
      cli.reset({ '.git/HEAD': '', 'package.json': APP })
      cli.write('../package.json', { workspaces: ['shared/*'] })
      cli.write('../shared/ui/package.json', { name: 'ui', version: '1.0.0', private: true })
      try {
        const { exitCode, stdout } = await cli.inup(['--json'])

        const { outdated, failed } = JSON.parse(stdout)
        expect(exitCode).toBe(0)
        expect(outdated.map((entry: { name: string }) => entry.name).sort()).toEqual([
          'chalk',
          'ui',
        ])
        expect(failed).toEqual([])
      } finally {
        rmSync(outside('package.json'))
        rmSync(outside('shared'), { recursive: true })
      }
    },
    SLOW
  )

  it.each(['aaa', 'zzz'])(
    'gets no advisory of the registry package that %s/, another project, is told about',
    async (other) => {
      cli.reset({
        'package.json': { name: 'top' },
        [`${other}/package.json`]: { name: 'other', dependencies: { ui: '^1.0.0' } },
        'sub/package.json': { name: 'sub', private: true, packageManager: 'pnpm@12.31.0' },
        'sub/pnpm-workspace.yaml': 'packages: [packages/*]\n',
        'sub/packages/ui/package.json': { name: 'ui', version: '1.0.0', private: true },
        'sub/packages/app/package.json': { name: 'app', dependencies: { ui: '^1.0.0' } },
      })
      cli.write('sub/.npmrc', `registry=${cli.registry}/\n`)
      cli.write(`${other}/.npmrc`, `registry=${cli.registry}/\n`)

      const { stdout } = await cli.inup(['--json'])

      const { outdated, vulnerableWithoutUpdate, failed } = JSON.parse(stdout)
      const files = (entries: { packageJsonPath: string }[]) =>
        entries.map((entry) =>
          relative(realpathSync(cli.root), entry.packageJsonPath).split(sep).join('/')
        )
      // The dependency that does mean the registry's package keeps its advisory.
      expect(outdated).toMatchObject([{ vulnerability: { highestSeverity: 'high' } }])
      expect(files(outdated)).toEqual([`${other}/package.json`])
      expect(files(failed)).toEqual(['sub/packages/app/package.json'])
      expect(vulnerableWithoutUpdate).toEqual([])
    },
    SLOW
  )

  it(
    'is left as it is by the picker, which selects everything else',
    async () => {
      // The fake npm needs `node` and the shell's tools, which the isolation takes from PATH.
      const PATH = [cli.bin, process.env.PATH].join(delimiter)
      const restoreNpmConfig = isolateNpmConfig(cli.dir)
      vi.stubEnv('PATH', PATH)
      const stdin = installFakeStdin()
      const stdout = captureStdout({ columns: 100, rows: 30, isTTY: true })
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const shown = () => stripVTControlCharacters(stdout.output())
      try {
        clearPackageCache()
        clearRegistryTargetCache()
        const run = new UpgradeRunner({ cwd: cli.root, audit: false }).run()
        await vi.waitFor(() => expect(shown()).toContain('chalk'), { timeout: 20_000 })
        await new Promise((resolve) => setTimeout(resolve, 500))
        await stdin.sendKeys('l')
        await stdin.sendKeys('\r')
        // The confirmation goes through console.log, and then waits for a key.
        await vi.waitFor(() => expect(log.mock.calls.join()).toContain('chalk'), {
          timeout: 20_000,
        })
        await stdin.sendKeys('y')
        await run
      } finally {
        log.mockRestore()
        stdout.restore()
        stdin.restore()
        restoreNpmConfig()
        vi.unstubAllEnvs()
      }

      expect(cli.read('packages/app/package.json')).toBe(APP.replace('^4.0.0', '^4.1.0'))
      expect(shown()).not.toContain('1.9.0')
    },
    SLOW
  )

  it(
    'is not what a protocol or an alias under its name stands for, and those stay as written',
    async () => {
      const specs = ['npm:chalk@4.0.0', 'workspace:^', 'link:../ui', 'file:../ui']
      const texts = specs.map((spec, index) =>
        JSON.stringify({ name: `app${index}`, dependencies: { ui: spec } })
      )
      for (const [index, text] of texts.entries()) {
        cli.write(`packages/app${index}/package.json`, text)
      }

      const { exitCode } = await cli.inup(['--apply', '--target', 'latest'])

      expect(exitCode).toBe(0)
      expect(specs.map((_, index) => cli.read(`packages/app${index}/package.json`))).toEqual(texts)
      expectOnlyChalkWritten()
    },
    SLOW
  )

  it(
    'keeps a private name when started in a folder that is no member',
    async () => {
      cli.write('packages/ui/package.json', { name: 'ui', version: '1.0.0', private: true })
      cli.write('examples/demo/package.json', APP)

      const { stdout, stderr } = await cli.inup(['--json'], { cwd: 'examples/demo' })

      expect(JSON.parse(stdout).outdated.map((entry: { name: string }) => entry.name)).toEqual([
        'chalk',
      ])
      expect(stderr).toContain('`ui` ^1.0.0 in package.json')
      expect(stderr).toContain('private')
    },
    SLOW
  )

  it(
    'says so when it is all that the command line names',
    async () => {
      const { stderr } = await cli.inup(['ui', '--json'])

      expect(stderr).toContain('ui is a package of this workspace and linked')
    },
    SLOW
  )
})

// The runs above are processes of their own, so this asks the detector here.
describe('what the detector says of a member', () => {
  async function load(options: { onlyPackages?: string[] } = {}) {
    const restoreNpmConfig = isolateNpmConfig(cli.dir)
    try {
      clearPackageCache()
      clearRegistryTargetCache()
      const warnings: string[] = []
      const detector = new PackageDetector({ cwd: cli.root, ...options })
      const packages = await detector.streamOutdatedPackages((event) => {
        if (event.type === 'warning') warnings.push(event.payload.message)
      })
      return { packages, warnings: warnings.join('\n') }
    } finally {
      restoreNpmConfig()
      vi.unstubAllEnvs()
    }
  }

  it(
    'fails the run when the members cannot be read, rather than asking about every name',
    async () => {
      const failure = vi
        .spyOn(WorkspaceMembers.prototype, 'load')
        .mockRejectedValue(new Error('no members'))

      await expect(load()).rejects.toThrow('no members')

      failure.mockRestore()
    },
    SLOW
  )

  it(
    'says that there is nothing to look up for one that is all that was named',
    async () => {
      const { packages, warnings } = await load({ onlyPackages: ['ui'] })

      expect(packages).toEqual([])
      expect(warnings).toContain('ui is a package of this workspace and linked')
    },
    SLOW
  )

  it(
    "marks what was not looked up as the project's own, where the name is looked up elsewhere",
    async () => {
      cli.reset({
        'package.json': { name: 'top', dependencies: { ui: '^1.0.0' } },
        'sub/package.json': { name: 'sub', private: true, packageManager: 'pnpm@12.31.0' },
        'sub/pnpm-workspace.yaml': 'packages: [packages/*]\n',
        'sub/packages/ui/package.json': { name: 'ui', version: '1.0.0', private: true },
        'sub/packages/app/package.json': { name: 'app', dependencies: { ui: '^1.0.0' } },
      })
      cli.write('sub/.npmrc', `registry=${cli.registry}/\n`)

      const { packages } = await load()

      expect(
        packages.map(({ latestVersion, lookupFailed, unpublished }) => ({
          latestVersion,
          lookupFailed,
          unpublished,
        }))
      ).toEqual([
        { latestVersion: '1.9.0', lookupFailed: undefined, unpublished: undefined },
        { latestVersion: 'unknown', lookupFailed: true, unpublished: true },
      ])
    },
    SLOW
  )

  // The members are read for their names before the scan reads them for what they depend on.
  it('parses the package.json of each member once', async () => {
    const texts = ['packages/ui/package.json', 'packages/app/package.json'].map(cli.read)
    const parse = vi.spyOn(JSON, 'parse')
    try {
      await load()
      expect(texts.map((text) => parse.mock.calls.filter(([one]) => one === text).length)).toEqual([
        1, 1,
      ])
    } finally {
      parse.mockRestore()
    }
  })

  it('still says why a member it could not read was left out', async () => {
    cli.write('packages/broken/package.json', '{ "name": "broken",')
    const { warnings, packages } = await load()

    expect(warnings).toContain(join('packages', 'broken', 'package.json'))
    expect(warnings.match(/broken/g)).toHaveLength(1)
    expect(packages.map((one) => one.name)).toEqual(['chalk'])
  })
})

describe('a pnpm catalog entry with the name of a member', () => {
  const workspace = (linking: boolean) => `packages:
  - packages/*
linkWorkspacePackages: ${linking}
catalog:
  ui: ^1.0.0
  chalk: ^4.0.0
`

  beforeEach(() => {
    cli.reset({
      'package.json': { name: 'root', private: true, packageManager: 'pnpm@10.34.10' },
      'packages/ui/package.json': { name: 'ui', version: '1.0.0' },
      'packages/app/package.json': {
        name: 'app',
        dependencies: { ui: 'catalog:', chalk: 'catalog:' },
      },
    })
  })

  it(
    'is left as it is where pnpm links one of two members with that name',
    async () => {
      cli.write('pnpm-workspace.yaml', workspace(true))
      cli.write('packages/ui/package.json', { name: 'ui', version: '0.5.0', private: true })
      cli.write('packages/ui-v2/package.json', { name: 'ui', version: '1.0.0', private: true })

      await cli.inup(['--apply'])

      expect(cli.read('pnpm-workspace.yaml')).toBe(workspace(true).replace('^4.0.0', '^4.1.0'))
    },
    SLOW
  )

  it(
    'is left as it is where pnpm links it',
    async () => {
      cli.write('pnpm-workspace.yaml', workspace(true))

      await cli.inup(['--apply'])

      expect(cli.read('pnpm-workspace.yaml')).toBe(workspace(true).replace('^4.0.0', '^4.1.0'))
    },
    SLOW
  )

  it(
    'is updated from the registry where pnpm links nothing, and the report says so',
    async () => {
      cli.write('pnpm-workspace.yaml', workspace(false))

      const { stderr } = await cli.inup(['--apply'])

      expect(cli.read('pnpm-workspace.yaml')).toBe(
        workspace(false).replace('^4.0.0', '^4.1.0').replace('^1.0.0', '^1.9.0')
      )
      expect(stderr).toContain('`ui` ^1.0.0 in pnpm-workspace.yaml (packages/ui is 1.0.0)')
    },
    SLOW
  )
})

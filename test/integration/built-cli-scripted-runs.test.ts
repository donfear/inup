import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CliProject, createCliProject, type RegistryPackage } from '../helpers/cli-project'

/**
 * What a scripted run leaves behind for whoever reads it later: the exit code, what is on stderr and
 * what is on the disk. The built CLI, against a registry on this machine.
 */

const PACKAGES: Record<string, RegistryPackage> = {
  host: { '2.0.0': {}, '1.5.0': {}, '1.0.0': {} },
  major: { '2.0.0': {}, '1.0.0': {} },
  patched: { '1.5.0': {}, '1.0.0': {} },
  fresh: { '1.1.0': { hoursOld: 1 }, '1.0.0': {} },
  same: { '1.0.0': {} },
}

// Each run is a process of its own: give a busy machine room.
const SLOW = 60_000

describe('a scripted run of the built CLI', () => {
  let project: CliProject

  beforeAll(async () => {
    project = await createCliProject(PACKAGES)
  }, SLOW)
  afterAll(() => project.close())

  const start = (manifest: Record<string, unknown>, files: Record<string, unknown> = {}) =>
    project.reset({ 'package.json': { name: 'root', ...manifest }, ...files })

  describe('with a pnpm catalog entry that is a peer range too', () => {
    const CATALOG = `packages:
  - 'packages/*' # all of them
catalog:
    host:   ^1.0.0   # keep in step with the docs
    same: "^1.0.0"
`
    const UPGRADED = CATALOG.replace('host:   ^1.0.0', 'host:   ^1.5.0')
    const WARNING = `Warning: 1 pnpm catalog entry is also a peer range, which moved with the upgrade:
   - host ^1.0.0 → ^1.5.0, in @demo/ui
To keep a peer range as it is, write it in that package.json instead of "catalog:".
`

    /** The workspace, with `sections` of the package in each folder that use the entry. */
    const workspace = (members: Record<string, { name: string; sections: string[] }>) => {
      const manifests = Object.entries(members).map(([folder, { name, sections }]) => [
        `packages/${folder}/package.json`,
        `${JSON.stringify({ name, ...Object.fromEntries(sections.map((section) => [section, { host: 'catalog:' }])) }, null, 4)}\n`,
      ])
      const files = Object.fromEntries(manifests)
      start({ packageManager: 'pnpm@10.0.0' }, { 'pnpm-workspace.yaml': CATALOG, ...files })
      return files as Record<string, string>
    }
    const UI = { name: '@demo/ui', sections: ['peerDependencies'] }
    const APP = { name: '@demo/app', sections: ['dependencies'] }

    it.each([
      ['the peer is found first', { a: UI, b: APP }],
      ['the peer is found last', { a: APP, b: UI }],
      [
        'one package has both',
        { ui: { ...UI, sections: ['peerDependencies', 'devDependencies'] } },
      ],
    ])(
      '--apply upgrades it and says whose peer range moved: %s',
      async (_, members) => {
        const manifests = workspace(members)
        const { stdout, stderr, exitCode } = await project.inup(['--apply'])
        expect(exitCode).toBe(0)
        expect(stdout).toContain('Successfully upgraded 1 package(s)')
        expect(stderr).toContain(WARNING)
        expect(stderr).not.toContain('@demo/app')
        expect(project.read('pnpm-workspace.yaml')).toBe(UPGRADED)
        for (const [path, content] of Object.entries(manifests)) {
          expect(project.read(path)).toBe(content)
        }
      },
      SLOW
    )

    it(
      'says it as well when started in the package that has the regular dependency',
      async () => {
        workspace({ app: APP, ui: UI })
        project.write('packages/app/.npmrc', `registry=${project.registry}/\n`)
        const { stderr } = await project.inup(['--apply'], { cwd: 'packages/app' })
        expect(project.read('pnpm-workspace.yaml')).toBe(UPGRADED)
        expect(stderr).toContain(WARNING)
      },
      SLOW
    )

    it.each(['--json', '--agent'])(
      '%s keeps stdout to the report and warns on stderr',
      async (format) => {
        workspace({ a: UI, b: APP })
        const { stdout, stderr } = await project.inup(['--apply', format])
        expect(stderr).toContain(WARNING)
        expect(stdout).not.toContain('Warning')
        if (format === '--json') {
          expect(JSON.parse(stdout).outdated).toMatchObject([
            { name: 'host', type: 'dependencies', applied: '^1.5.0' },
          ])
        }
      },
      SLOW
    )

    it(
      'warns when the install fails, because the new range stays written',
      async () => {
        workspace({ a: UI, b: APP })
        // The manifest the fake pnpm looks at is the one in the root.
        project.write('npm-refuses', '"name": "root"')
        const { stderr, exitCode } = await project.inup(['--apply'])
        expect(exitCode).toBe(2)
        expect(project.read('pnpm-workspace.yaml')).toBe(UPGRADED)
        expect(stderr).toContain(WARNING)
      },
      SLOW
    )

    it(
      'does not warn when nothing moved: --verify put it back, or the run only looked',
      async () => {
        workspace({ a: UI, b: APP })
        project.write(
          'old-host.js',
          "const file = require('node:fs').readFileSync('pnpm-workspace.yaml', 'utf-8')\nprocess.exit(file.includes('^1.0.0   #') ? 0 : 1)\n"
        )
        const verified = await project.inup(['--apply', '--verify', 'node old-host.js'])
        const looked = await project.inup(['--check'])
        expect(project.read('pnpm-workspace.yaml')).toBe(CATALOG)
        expect(looked.exitCode).toBe(1)
        for (const { stderr } of [verified, looked]) expect(stderr).not.toContain('peer range')
      },
      SLOW
    )

    it(
      'lists an entry that is only ever a peer, and never writes it',
      async () => {
        workspace({ a: UI, b: { ...UI, name: '@demo/forms' } })
        const { stdout, stderr, exitCode } = await project.inup(['--apply', '--target', 'latest'])
        expect(exitCode).toBe(0)
        expect(stdout).toContain('host  ^1.0.0 → 2.0.0  [peerDependencies] (major)')
        expect(stdout).toMatch(
          /\n\nNothing was upgraded:\n {2}a peer range, which --apply never writes: host\n$/
        )
        expect(stderr).not.toContain('Warning')
        expect(project.read('pnpm-workspace.yaml')).toBe(CATALOG)
      },
      SLOW
    )
  })

  describe('--apply with nothing to write', () => {
    it(
      'names what is left and what keeps each from being upgraded',
      async () => {
        start(
          {
            packageManager: 'pnpm@10.0.0',
            dependencies: { major: '^1.0.0', patched: '^1.0.0', fresh: '^1.0.0', same: '^1.0.0' },
            peerDependencies: { host: '^1.0.0' },
          },
          {
            'pnpm-workspace.yaml':
              "patchedDependencies:\n  patched@1.0.0: 'patches/patched.patch'\n",
          }
        )
        const before = project.read('package.json')
        const args = ['--apply', '--minimum-release-age', '1440']
        const { stdout, stderr, exitCode } = await project.inup(args)
        expect(exitCode).toBe(0)
        // Last, below the list of what the cooldown holds back, which is another reason.
        expect(stdout).toMatch(/\nHeld by release-age cooldown \(1\):\n {2}fresh {2}1\.1\.0 /)
        expect(stdout.split('\n\n').at(-1)).toBe(
          [
            'Nothing was upgraded:',
            '  a peer range, which --apply never writes: host',
            '  outside --target minor: major',
            '  tied to its version by a pnpm patch: patched',
            '',
          ].join('\n')
        )
        expect(stderr).toContain('patched (patch patched@1.0.0)')
        expect(project.read('package.json')).toBe(before)
      },
      SLOW
    )

    it(
      'blames --target only for what it leaves out',
      async () => {
        start({ peerDependencies: { host: '^1.0.0' } })
        const peer = await project.inup(['--apply'])
        expect(peer.stdout).toContain('\n\nNothing was upgraded:\n  a peer range')
        expect(peer.stdout).not.toContain('--target')

        start({ dependencies: { host: '^1.0.0' } })
        const patch = await project.inup(['--apply', '--target', 'patch'])
        expect(patch.stdout).toContain('Nothing was upgraded:\n  outside --target patch: host\n')

        start({ dependencies: { same: '^1.0.0' } })
        const { stdout } = await project.inup(['--apply'])
        expect(stdout).toBe('All dependencies are up to date — no upgrades needed.\n')
      },
      SLOW
    )

    it(
      'keeps the report for an agent, or a script, alone on stdout',
      async () => {
        start({ dependencies: { major: '^1.0.0' } })
        const { stdout } = await project.inup(['--apply', '--agent'])
        expect(stdout).toMatch(/^# inup report\n\nNothing was written\.\n/)
        expect(stdout).not.toMatch(/Nothing was upgraded|package\(s\) outdated/)

        const json = await project.inup(['--apply', '--json'])
        expect(JSON.parse(json.stdout).summary).toMatchObject({ outdated: 1, applied: 0 })
      },
      SLOW
    )
  })

  describe('with a value of the wrong type in the config file', () => {
    it(
      'names the key and the value, and goes on without it',
      async () => {
        start(
          { dependencies: { host: '^1.0.0', major: '^1.0.0', patched: '^1.0.0' } },
          {
            'inup.config.json': {
              ignore: [['host'], 'patched', { name: 'major' }, 7],
              exclude: 'fixtures',
              native: 'false',
              showPeerDependencyVulnerabilities: 'yes',
              showOptionalDependencyVulnerabilities: 1,
            },
          }
        )
        const { stdout, stderr, exitCode } = await project.inup(['--json'])
        const warnings = stderr.split('\n').filter((line) => line.startsWith('Warning: '))
        expect(warnings).toEqual([
          'Warning: ignoring invalid entries of "ignore" in project config (expected strings such as "react", got ["host"], {"name":"major"}, 7)',
          'Warning: ignoring invalid "exclude" in project config (expected a list such as ["react"], got "fixtures")',
          'Warning: ignoring invalid "showPeerDependencyVulnerabilities" in project config (expected true or false, got "yes")',
          'Warning: ignoring invalid "showOptionalDependencyVulnerabilities" in project config (expected true or false, got 1)',
          'Warning: ignoring invalid "native" in project config (expected true or false, got "false")',
        ])
        expect(exitCode).toBe(0)
        // What is right in the list still counts.
        const report = JSON.parse(stdout)
        expect(report.ignored).toEqual(['patched'])
        expect(report.outdated.map(({ name }: { name: string }) => name)).toEqual(['host', 'major'])
      },
      SLOW
    )
  })

  describe('with a package.json that can’t be read', () => {
    const BROKEN = '{ "name": "broken", }\n'
    const HINT =
      'If one is broken on purpose, such as a test fixture, add its folder to "exclude" in the config file.'

    it(
      '--check exits 2 and says how to leave out one that is broken on purpose',
      async () => {
        start({ dependencies: { same: '^1.0.0' } }, { 'fixtures/bad/package.json': BROKEN })
        const { stdout, stderr, exitCode } = await project.inup(['--check'])
        expect(exitCode).toBe(2)
        expect(stdout).toBe('No updates found, but 1 package.json file(s) could not be read.\n')
        expect(stderr).toContain('- fixtures/bad/package.json: ')
        expect(stderr).toContain(HINT)

        // Which is true.
        project.write('inup.config.json', { exclude: ['^fixtures/bad'] })
        const excluded = await project.inup(['--check'])
        expect(excluded.exitCode).toBe(0)
        expect(excluded.stdout).toBe('All dependencies are up to date — no upgrades needed.\n')
        expect(excluded.stderr).not.toContain('could not be read')
      },
      SLOW
    )

    it(
      '--check exits 2 when there are updates as well, and a run that only reports exits 0',
      async () => {
        start({ dependencies: { major: '^1.0.0' } }, { 'fixtures/bad/package.json': BROKEN })
        expect((await project.inup(['--check'])).exitCode).toBe(2)
        const { stdout, stderr, exitCode } = await project.inup(['--json'])
        expect(exitCode).toBe(0)
        expect(JSON.parse(stdout).summary.unreadable).toBe(1)
        expect(stderr).not.toContain(HINT)
      },
      SLOW
    )

    it(
      'says both when a package could not be looked up either',
      async () => {
        start({ dependencies: { unheard: '^1.0.0' } }, { 'fixtures/bad/package.json': BROKEN })
        const { stdout, exitCode } = await project.inup(['--check'])
        expect(exitCode).toBe(2)
        expect(stdout).toBe(
          'No updates found, but 1 package(s) could not be checked and 1 package.json file(s) could not be read.\n'
        )
      },
      SLOW
    )

    it.each([
      ['a comma too many', '{\n  "name": "root",\n}\n', /JSON at position \d+/],
      ['nothing in it', '', /Unexpected end of JSON input/],
      ['null', 'null\n', /expected a JSON object/],
      ['a list', '[]\n', /expected a JSON object/],
    ])(
      'stops with one line that names the one inup was started for: %s',
      async (_, content, reason) => {
        project.reset({ 'package.json': content })
        for (const flag of ['--check', '--json', '--apply']) {
          const { stdout, stderr, exitCode } = await project.inup([flag])
          expect(exitCode).toBe(2)
          expect(stdout).toBe('')
          const [line, ...more] = stderr.trimEnd().split('\n')
          expect(line).toMatch(/^Error: .*package\.json could not be read: /)
          expect(line).toContain(join('project', 'package.json'))
          expect(line).toMatch(reason)
          expect(more).toEqual([])
        }
      },
      SLOW
    )

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'says so when it has no permission',
      async () => {
        start({})
        chmodSync(join(project.root, 'package.json'), 0o000)
        const { stderr, exitCode } = await project.inup(['--check'])
        expect(exitCode).toBe(2)
        expect(stderr).toMatch(/^Error: .*package\.json could not be read: EACCES.*\n$/)
      },
      SLOW
    )
  })
})

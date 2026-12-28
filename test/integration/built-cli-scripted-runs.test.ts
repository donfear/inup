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

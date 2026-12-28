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
})

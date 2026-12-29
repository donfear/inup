import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CliProject, createCliProject } from '../helpers/cli-project'

/**
 * The built CLI with a release-age cooldown from .npmrc: it holds the newest version back, and what a
 * report says of a version has to be about the one it offers instead.
 */
const PACKAGES = {
  // All of them are deprecated, so the newer ones are offered all the same. Newest first.
  sunset: {
    '3.0.0': { hoursOld: 1, deprecated: 'use something else', engines: { node: '>=99' } },
    '2.0.0': { deprecated: 'use 3.x', engines: { node: '>=98' } },
    '1.0.0': { deprecated: 'use 2.x', engines: { node: '>=10' } },
  },
}

describe('the version offered while a newer one is held back', () => {
  let cli: CliProject

  beforeAll(async () => {
    cli = await createCliProject(PACKAGES)
  }, 60_000)
  afterAll(() => cli.close())

  it('comes with its own deprecation message and Node.js range in every report', async () => {
    cli.reset({
      '.npmrc': `registry=${cli.registry}/\nmin-release-age=7\n`,
      'package.json': { name: 'app', dependencies: { sunset: '^1.0.0' } },
    })

    const report = JSON.parse((await cli.inup(['--json'])).stdout)
    expect(report.outdated).toMatchObject([
      {
        latest: '2.0.0',
        deprecated: 'use 3.x',
        enginesNode: '>=98',
        heldByCooldown: { version: '3.0.0' },
      },
    ])

    const agent = (await cli.inup(['--agent'])).stdout
    expect(agent).toContain('2.0.0 is deprecated: `use 3.x`')
    expect(agent).toContain('2.0.0 requires Node >=98')
    expect(agent).not.toContain('>=99')
    expect(agent).not.toContain('use something else')

    expect((await cli.inup([])).stdout).toContain('[deprecated]')
  }, 60_000)
})

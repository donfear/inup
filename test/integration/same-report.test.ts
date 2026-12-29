import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CliProject, createCliProject, type RegistryPackage } from '../helpers/cli-project'

/**
 * A report gets committed, cached and compared with yesterday's. So an unchanged project has to give
 * the same bytes in every run, whichever file and answer comes first, in every language of the machine.
 */

// Estonian has `z` before `t`, and in Czech `ch` is a letter of its own that comes after `h`.
const NAMES = ['chalk', 'commander', 'husky', 'typescript', 'zod']

const PACKAGES: Record<string, RegistryPackage> = {
  '@acme/ui': { '2.0.0': {}, '1.0.0': {} },
  ...Object.fromEntries(NAMES.map((name) => [name, { '2.0.0': {}, '1.5.0': {}, '1.0.0': {} }])),
  shared: { '3.0.0': {}, '2.0.0': {}, '1.0.0': {} },
  entry: { '1.5.0': {}, '1.0.0': {} },
  // The first is where the latest tag is: what inup does not offer, and why.
  tagged: { '1.0.0': {}, '1.5.0': {}, '1.6.0': {} },
  given: { '1.1.0': { deprecated: 'old' }, '1.0.0': {} },
}

const vulnerable = (name: string, range: string) =>
  [1, 2].map((id) => ({ ghsa: `GHSA-${name}-${id}`, severity: 'high', ranges: { [id]: range } }))

const CATALOG = `packages:
  - packages/*
catalog:
  entry: ^1.0.0
`

/** A workspace whose members disagree, with something of every list that a report has. */
function files() {
  const members = Array.from({ length: 12 }, (_, index) => [
    `packages/m${index}/package.json`,
    {
      name: `member-${index}`,
      [index % 3 === 0 ? 'devDependencies' : 'dependencies']: {
        shared: `^${1 + (index % 2)}.0.0`,
        [NAMES[index % NAMES.length]]: '^1.0.0',
        missing: '^1.0.0',
        tagged: index % 2 === 0 ? '^1.0.0' : '~1.0.0',
        given: '^1.0.0',
      },
      [index % 2 === 0 ? 'peerDependencies' : 'optionalDependencies']: { entry: 'catalog:' },
    },
  ])
  return {
    ...Object.fromEntries(members),
    'package.json': {
      name: 'root',
      packageManager: 'pnpm@10.0.0',
      dependencies: { '@acme/ui': '^1.0.0', '@gone/one': '^1.0.0', '@gone/two': '^1.0.0' },
    },
    'pnpm-workspace.yaml': CATALOG,
    'broken/b/package.json': '{',
    'broken/a/package.json': '{',
    'one/lib/package.json': { name: 'one' },
    'two/lib/package.json': { name: 'two' },
  }
}

// Each run is a process of its own: give a busy machine room.
const SLOW = 120_000

describe('the reports of an unchanged project', () => {
  let project: CliProject

  beforeAll(async () => {
    project = await createCliProject(PACKAGES, {
      shared: vulnerable('shared', '<3.0.0'),
      zod: vulnerable('zod', '<2.0.0'),
      typescript: vulnerable('typescript', '<2.0.0'),
      tagged: vulnerable('tagged', '<1.5.0'),
    })
  }, SLOW)
  afterAll(() => project.close())

  const run = async (args: string[], options: Parameters<CliProject['inup']>[1]) => {
    project.reset(files())
    const { stdout, stderr, exitCode } = await project.inup(args, options)
    return { stdout, stderr, exitCode }
  }

  it.each([['--json'], ['--agent'], ['--check'], ['--apply']])(
    '%s says the same in the same order, whatever the disk and the registry answer first',
    async (flag) => {
      const first = await run([flag], { answerOrder: 1 })

      expect(first.stdout).toContain('chalk')
      // The versions that are not offered are in every one of them, the fix among them.
      expect(first.stdout + first.stderr).toContain('1.5.0')
      for (let answerOrder = 2; answerOrder <= 4; answerOrder++) {
        expect(await run([flag], { answerOrder })).toEqual(first)
      }
    },
    SLOW
  )

  it.each([['--json'], ['--check']])(
    '%s says the same in every language of the machine',
    async (flag) => {
      const english = await run([flag], { env: { LC_ALL: 'en_US.UTF-8' } })

      expect(english.stdout.indexOf('typescript')).toBeLessThan(english.stdout.indexOf('zod'))
      for (const LC_ALL of ['et_EE.UTF-8', 'cs_CZ.UTF-8']) {
        expect(await run([flag], { env: { LC_ALL } })).toEqual(english)
      }
    },
    SLOW
  )
})

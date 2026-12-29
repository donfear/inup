// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a literal ${...} in an .npmrc
import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type CliProject, createCliProject, sectionOf } from '../helpers/cli-project'

/**
 * An agent may stop reading at the first line. So while something could not be checked, no line of
 * `--agent` says that there are no updates without saying how much was not looked at. The built
 * CLI, against a registry on this machine.
 */

// Each run is a process of its own: give a busy machine room.
const SLOW = 60_000

describe('inup --agent when something could not be checked', () => {
  let project: CliProject
  /** An address where nothing listens. */
  let down = ''

  beforeAll(async () => {
    project = await createCliProject({
      current: { '1.0.0': {} },
      stale: { '1.1.0': {}, '1.0.0': {} },
    })
    const server = createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    down = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    await new Promise((resolve) => server.close(resolve))
  }, SLOW)
  afterAll(() => project.close())

  /** A project that declares `names`. The registry has `current` and `stale`, and no other. */
  const start = (names: string[], files: Record<string, unknown> = {}) =>
    project.reset({
      'package.json': {
        name: 'root',
        dependencies: Object.fromEntries(names.map((name) => [name, '^1.0.0'])),
      },
      ...files,
    })

  const agent = async (...args: string[]) => {
    const run = await project.inup(['--agent', ...args])
    expect(run.exitCode).toBe(0)
    return run
  }
  /** The lines before the first section. */
  const headline = (report: string) => report.split('\n\n')[1]
  const RETRY =
    '- Where a registry lookup failed, run inup again. If it fails again, tell the user: the registry may be down, not have the package, or refuse access, which a warning on stderr says.'

  it.each([
    [['left'], 'Scanned 1 declared dependency: updates unknown, the package could not be checked.'],
    [
      ['left', 'right'],
      'Scanned 2 declared dependencies: updates unknown, none of the 2 packages could be checked.',
    ],
  ])(
    'says that nothing is known when no registry answers: %j',
    async (names, sentence) => {
      start(names, { '.npmrc': `registry=${down}\n` })
      const { stdout } = await agent()
      expect(headline(stdout)).toBe(`${sentence}\nVulnerabilities were not checked.`)
      expect(stdout).not.toMatch(/no updates|up to date/i)
      expect(sectionOf(stdout, 'Next steps')).toBe(RETRY)
      expect(sectionOf(stdout, 'Not checked')).toContain(
        `- Updates unknown, the registry lookup failed: ${names.join(', ')}`
      )
    },
    SLOW
  )

  it.each([
    [['current', 'lost'], '1 package could'],
    [['current', 'lost', 'gone'], '2 packages could'],
  ])(
    'says how many could not be checked beside those without an update: %j',
    async (names, count) => {
      start(names)
      const { stdout } = await agent()
      expect(headline(stdout)).toBe(
        `Scanned ${names.length} declared dependencies: no updates found, but ${count} not be checked.`
      )
      expect(sectionOf(stdout, 'Next steps')).toBe(RETRY)
    },
    SLOW
  )

  it(
    'says it in the sentence that counts the updates',
    async () => {
      start(['stale', 'lost'])
      const { stdout } = await agent()
      expect(headline(stdout).split('\n')[0]).toBe(
        'Scanned 2 declared dependencies. Packages with a compatible update: 1, with a breaking one: 0, vulnerable: 0; 1 package could not be checked for updates.'
      )
      expect(sectionOf(stdout, 'Next steps')).toContain(RETRY)
    },
    SLOW
  )

  it(
    '--apply does not read as done',
    async () => {
      start(['stale', 'lost'])
      expect(headline((await agent('--apply')).stdout)).toBe(
        'Upgraded 1 package in 1 file and installed.\nNo updates left, but 1 package could not be checked.'
      )
      expect(headline((await agent('--apply')).stdout)).toBe(
        'Nothing was written.\nNo updates left, but 1 package could not be checked.'
      )

      start(['left'], { '.npmrc': `registry=${down}\n` })
      expect(headline((await agent('--apply')).stdout)).toBe(
        'Nothing was written.\nUpdates unknown: the package could not be checked.\nVulnerabilities were not checked.'
      )
    },
    SLOW
  )

  it(
    'counts a package.json that could not be read, and says what to do',
    async () => {
      const broken = { 'packages/a/package.json': '{ "name": "a", }\n' }
      start(['current'], broken)
      const { stdout } = await agent()
      expect(headline(stdout)).toBe(
        'Scanned 1 declared dependency: no updates found, but 1 package.json file could not be read.'
      )
      expect(sectionOf(stdout, 'Next steps')).toBe(
        '- Fix each package.json that could not be read, then run inup again. One that is broken on purpose, such as a test fixture, can be left out with "exclude" in the config file.'
      )

      start(['current', 'lost'], {
        ...broken,
        'inup.config.json': { ignore: ['stale'] },
        'packages/b/package.json': { name: 'b', dependencies: { stale: '^1.0.0' } },
      })
      expect(headline((await agent()).stdout)).toBe(
        'Scanned 2 declared dependencies: no updates found, but 1 package could not be checked, 1 package.json file could not be read and 1 ignored package was not checked.'
      )
    },
    SLOW
  )

  it(
    'counts what the config ignores, and asks for nothing to be done about it',
    async () => {
      start(['current', 'stale', 'lost'], { 'inup.config.json': { ignore: ['stale', 'lost'] } })
      const { stdout } = await agent()
      expect(headline(stdout)).toBe(
        'Scanned 1 declared dependency: no updates found, but 2 ignored packages were not checked.'
      )
      expect(sectionOf(stdout, 'Next steps')).toBeUndefined()
    },
    SLOW
  )

  it(
    'names the config that keeps a package from being looked up, as the warning does',
    async () => {
      const npmrc = [
        `registry=${project.registry}/`,
        '@acme:registry=${INUP_TEST_UNSET}',
        `//${new URL(project.registry).host}/:_authToken=made-up-token`,
        '',
      ].join('\n')
      start(['current', '@acme/left', '@acme/right', 'lost'], { '.npmrc': npmrc })
      const { stdout, stderr } = await agent()

      const file = join(realpathSync.native(project.root), '.npmrc')
      const reason = `@acme:registry in ${file} uses \${INUP_TEST_UNSET}, which is not set, so @acme packages are not looked up`
      expect(stderr).toContain(`Warning: npm config: ${reason}\n`)
      expect(sectionOf(stdout, 'Not checked')?.split('\n').slice(0, 2)).toEqual([
        '- Updates unknown, the registry lookup failed: lost',
        `- Updates unknown, \`${reason}\`: @acme/left, @acme/right`,
      ])
      expect(sectionOf(stdout, 'Next steps')).toBe(
        [
          '- Where a config file or a variable is why a package was not looked up, fix what "Not checked" names, then run inup again.',
          RETRY,
        ].join('\n')
      )
      expect(stdout).not.toContain('made-up-token')
    },
    SLOW
  )

  it(
    'names a bunfig.toml that cannot be read',
    async () => {
      start([], {
        'package.json': {
          name: 'root',
          packageManager: 'bun@1.4.4',
          dependencies: { current: '^1.0.0' },
        },
        'bunfig.toml': '[install\nregistry = "made-up-token"\n',
      })
      const { stdout } = await agent()
      expect(headline(stdout).split('\n')[0]).toBe(
        'Scanned 1 declared dependency: updates unknown, the package could not be checked.'
      )
      expect(sectionOf(stdout, 'Not checked')).toMatch(
        /^- Updates unknown, `could not read .*bunfig\.toml \(it is not valid TOML\), so packages whose registry it may name are not looked up`: current$/m
      )
      expect(sectionOf(stdout, 'Next steps')).not.toContain(RETRY)
      expect(stdout).not.toContain('made-up-token')
    },
    SLOW
  )

  /** What `--debug` wrote in a temp folder of its own. */
  const debugRun = async (args: string[], env: Record<string, string>) => {
    const temp = join(project.root, 'temp')
    const run = await project.inup([...args, '--debug'], {
      env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp },
      status: () => 500,
    })
    const folder = join(temp, 'inup')
    const log = readdirSync(folder).map((file) => readFileSync(join(folder, file), 'utf-8'))
    return { ...run, everything: [run.stdout, run.stderr, ...log].join('\n') }
  }

  // Windows calls a name that is too long a missing file, and a missing file is no error.
  it.skipIf(process.platform === 'win32')(
    'never fills a variable into the path of a file that it names',
    async () => {
      const written = `./${'a'.repeat(240)}${'${MADEUP_TOKEN}'}`
      start(['current'], { '.npmrc': `userconfig=${written}\n` })
      const env = { MADEUP_TOKEN: 'made-up-SECRET-value-123' }

      const file = join(realpathSync.native(project.root), '.npmrc')
      const reason = `could not read the file named by userconfig=${written} in ${file} (ENAMETOOLONG), so packages whose registry it may name are not looked up`
      const agentRun = await debugRun(['--agent'], env)
      expect(agentRun.stderr).toContain(`Warning: npm config: ${reason}\n`)
      expect(sectionOf(agentRun.stdout, 'Not checked')).toContain(reason)
      expect(agentRun.everything).not.toContain('made-up-SECRET')

      for (const args of [['--json'], []]) {
        const run = await debugRun(args, env)
        expect(run.stderr).toContain(reason)
        expect(run.everything).not.toContain('made-up-SECRET')
      }
    },
    SLOW
  )

  it(
    'never names the host that a variable gives a registry',
    async () => {
      const { port } = new URL(project.registry)
      start(['current', 'lost'], { '.npmrc': `registry=http://\${MADEUP_HOST}:${port}/\n` })
      const env = { MADEUP_HOST: 'localhost' }

      const file = join(realpathSync.native(project.root), '.npmrc')
      const named = `the registry that registry in ${file} takes from a variable`
      const json = await debugRun(['--json'], env)
      expect(JSON.parse(json.stdout).unaudited).toMatchObject([{ registry: named }])
      expect(json.everything).not.toContain('localhost')

      const agentRun = await debugRun(['--agent'], env)
      expect(sectionOf(agentRun.stdout, 'Not checked')).toContain('takes from a variable')
      expect(agentRun.everything).not.toContain('localhost')
    },
    SLOW
  )
})

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { render } from '../../action/render-pr-body.mjs'
import { type CliProject, createCliProject, sectionOf } from '../helpers/cli-project'

/**
 * Four vulnerable packages with nothing to upgrade to, each for another reason, in one project:
 * every report of the built CLI has to name each of them once, with the right reason.
 */
const PACKAGES = {
  // The installed version came out two days ago, and nothing newer exists: it may be a bad release.
  fresh: { '2.0.0': { hoursOld: 48 }, '1.0.0': {} },
  waiting: { '1.0.1': { hoursOld: 1 }, '1.0.0': {} },
  stuck: { '1.0.0': {} },
  skipped: { '1.0.1': {}, '1.0.0': {} },
}
const hole = (id: number, range: string) => [
  { ghsa: `GHSA-aaaa-bbbb-000${id}`, severity: 'high', ranges: { [id]: range } },
]
const HOLES = {
  fresh: hole(1, '2.0.0'),
  waiting: hole(2, '<1.0.1'),
  stuck: hole(3, '>=0'),
  skipped: hole(4, '<1.0.1'),
}

const FRESH = `1 package(s) have a known vulnerability that no upgrade on offer fixes, in a version that is itself inside the release-age cooldown (7d, from .npmrc):
  fresh  ^2.0.0  [vuln: 1 high]  published 2d ago
Consider an older version until there is a fix.`
const WAITING = `1 package(s) have a known vulnerability whose fix the release-age cooldown (7d, from .npmrc) holds back:
  waiting  ^1.0.0 → 1.0.1  [vuln: 1 high]  published 1h ago, 6d left
    To take it now, add "waiting" to min-release-age-exclude in .npmrc.`

describe('vulnerable packages without an update, under a release-age cooldown', () => {
  let cli: CliProject

  beforeAll(async () => {
    cli = await createCliProject(PACKAGES, HOLES)
  }, 60_000)
  afterAll(() => cli.close())

  const all = { fresh: '^2.0.0', waiting: '^1.0.0', stuck: '^1.0.0', skipped: '^1.0.0' }
  const setUp = (dependencies: Record<string, string> = all) =>
    cli.reset({
      '.npmrc': `registry=${cli.registry}/\nmin-release-age=7\n`,
      'inup.config.json': { ignore: ['skipped'] },
      'package.json': { name: 'app', dependencies },
    })

  it('are in one list of --json, each with its reason', async () => {
    setUp()
    const { stdout, stderr, exitCode } = await cli.inup(['--json'])
    const report = JSON.parse(stdout)

    expect(report.summary).toMatchObject({ total: 3, outdated: 0, vulnerable: 3, heldFixes: 1 })
    expect(report).not.toHaveProperty('installedInCooldown')
    expect(report.ignored).toEqual(['skipped'])
    const entries = report.vulnerableWithoutUpdate.map((entry: Record<string, unknown>) => [
      entry.name,
      entry.reason,
      entry.installedInCooldown,
    ])
    const age = {
      publishedAt: expect.stringMatching(/^\d{4}-.+Z$/),
      ageMinutes: 48 * 60,
      eligibleInMinutes: 5 * 24 * 60,
    }
    expect(entries.sort()).toEqual([
      ['fresh', 'noFix', age],
      ['stuck', 'noFix', undefined],
      ['waiting', 'heldByCooldown', undefined],
    ])
    expect(stderr).toContain(`Warning: ${WAITING}\n\n${FRESH}`)
    expect(stderr).not.toContain('stuck')
    expect(exitCode).toBe(0)

    // What the GitHub Action makes of it.
    const body = render(report)
    for (const name of ['fresh', 'waiting', 'stuck']) {
      // How to take a held version names it as well: "add `waiting` to …".
      expect(body.match(new RegExp(`(?<!add )\`${name}\``, 'g')), name).toHaveLength(1)
    }
    expect(body.match(/\[!CAUTION\]/g)).toHaveLength(2)
    expect(body).toContain('**3** with a known vulnerability (**3** without an upgrade).')
  }, 30_000)

  it('are under the right heading of --agent, each once', async () => {
    setUp()
    const { stdout } = await cli.inup(['--agent'])

    expect(stdout).toContain('vulnerable: 3; 1 ignored package was not checked.')
    const none = sectionOf(stdout, 'Vulnerable: no update fixes everything')
    expect(none).toMatch(
      /^- fresh \^2\.0\.0: high, 1 advisory; there is no newer version; the declared version came out 2d ago, within the release-age cooldown, so it may be a bad release/m
    )
    expect(none).toMatch(/^- stuck \^1\.0\.0: high, 1 advisory; there is no newer version$/m)
    expect(sectionOf(stdout, 'Vulnerable: the fix is held back')).toMatch(
      /^- waiting \^1\.0\.0: high, 1 advisory; 1\.0\.1 fixes it, but the release-age cooldown holds it back \(6d left\)\. To take it now: /
    )
    expect(sectionOf(stdout, 'Next steps')).toContain(
      '- Where a vulnerable version came out within the cooldown, tell the user first.'
    )
    expect(sectionOf(stdout, 'Not checked')).toBe(
      '- Ignored by the config, so neither updates nor vulnerabilities were looked up: skipped'
    )
    const lines = stdout.split('\n').filter((line) => /^- (fresh|waiting|stuck) /.test(line))
    expect(lines).toHaveLength(3)
    expect(stdout).not.toContain('Too new')
  }, 30_000)

  it('are in one block each of the text report, and fail --check', async () => {
    setUp()
    const { stdout, exitCode } = await cli.inup(['--check'])

    expect(stdout.trimEnd().split('\n\n')).toEqual([
      'No updates found.',
      WAITING,
      FRESH,
      '1 package(s) have a known vulnerability that no upgrade on offer fixes:\n  stuck  ^1.0.0  [vuln: 1 high → no newer version]',
      '1 package(s) were not checked, because the config ignores them: skipped.',
    ])
    expect(exitCode).toBe(1)
  }, 30_000)

  it.each([
    ['fresh', '^2.0.0', 1],
    ['waiting', '^1.0.0', 1],
    ['stuck', '^1.0.0', 0],
    ['skipped', '^1.0.0', 0],
  ])(
    'alone, %s %s ends --check with %i',
    async (name, range, expected) => {
      setUp({ [name]: range })
      for (const args of [['--check'], ['--check', '--json'], ['--check', '--agent']]) {
        expect((await cli.inup(args)).exitCode, args.join(' ')).toBe(expected)
      }
    },
    30_000
  )

  it('are left as they are by --apply, which says the same', async () => {
    setUp()
    const before = cli.read('package.json')
    const { stdout, stderr } = await cli.inup(['--apply', '--target', 'latest'])
    expect(cli.read('package.json')).toBe(before)
    // Once: nothing was written, so the report is on stdout, and stderr doesn't repeat it.
    expect(stdout).toContain(`${WAITING}\n\n${FRESH}`)
    expect(stderr).not.toContain('known vulnerability')
  }, 30_000)
})

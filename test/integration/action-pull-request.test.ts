import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HeadlessReport } from '../../src/features/headless'
import type { AdvisoryEndpointOptions, Hole } from '../helpers/advisory-endpoint'
import { MARK } from '../helpers/agent-report'
import { type CliProject, createCliProject, type RegistryPackage } from '../helpers/cli-project'
import {
  appliedIn,
  countsIn,
  expectSameCounts,
  sectionIn,
  shuffled,
  strangersIn,
} from '../helpers/pull-request-text'

/**
 * The text of the GitHub Action's pull request, made the way the Action makes it: the built CLI
 * upgrades a project, and the script turns its report into the text. What the text says has to be
 * what is on the disk afterwards.
 */

const EVIL = `${MARK}](https://evil.example) @octocat [approve](https://evil.example/2 \`\`x\` | <b>`
const TICKS = `${'`'.repeat(80)} [approve](https://evil.example) @octocat ${MARK}`
const MANY = Array.from({ length: 700 }, (_, i) => `many-package-${String(i).padStart(3, '0')}`)

const PACKAGES: Record<string, RegistryPackage> = {
  all: { '2.0.0': {}, '1.1.0': {}, '1.0.1': {}, '1.0.0': {} },
  major: { '2.0.0': {}, '1.0.0': {} },
  tilde: { '1.9.0': {}, '1.2.9': {}, '1.2.3': {}, '0.9.0': {} },
  below: { '0.3.0': {}, '0.2.5': {}, '0.2.3': {} },
  left: { '2.0.0': {}, '1.3.0': {}, '1.2.0': {}, '1.0.0': {} },
  stuck: { '1.0.0': {} },
  waiting: { '1.0.1': { hoursOld: 1 }, '1.0.0': {} },
  half: { '2.0.0': {}, '1.1.0': {}, '1.0.1': {}, '1.0.0': {} },
  strange: { '1.1.0': {}, '1.0.0': {} },
  // The first is where the latest tag is.
  unreleased: { '1.0.0': {}, '1.1.0': {} },
  given: { '1.1.0': { deprecated: `${MARK} @octocat` }, '1.0.0': {} },
  ...Object.fromEntries(
    MANY.map((name) => [name, { '2.0.0': {}, '1.10.0': {}, '1.9.0': {}, '1.0.0': {} }])
  ),
}
const hole = (
  id: number,
  range: string,
  severity = 'high',
  ghsa = `GHSA-aaaa-bbbb-${id}`
): Hole => ({
  ghsa,
  severity,
  ranges: { [id]: range },
})
const HOLES: Record<string, Hole[]> = {
  left: [hole(1001, '<1.2.0', 'critical'), hole(1002, '<1.0.1', 'low')],
  stuck: [hole(1003, '>=0')],
  waiting: [hole(1004, '<1.0.1')],
  half: [hole(1005, '<1.0.1'), hole(1006, '<1.1.0', 'moderate'), hole(1007, '<2.0.0', 'low')],
  strange: [hole(1008, '<1.1.0', 'high', EVIL), hole(1010, '<1.1.0', 'low', TICKS)],
  [MANY[699]]: [hole(1009, '<1.1.0')],
  unreleased: [hole(1011, '<1.1.0')],
}

const SLOW = 60_000

describe('the pull request of the GitHub Action', () => {
  let project: CliProject

  beforeAll(async () => {
    project = await createCliProject(PACKAGES, HOLES)
  }, SLOW)
  afterAll(() => project.close())

  const render = (report: HeadlessReport, target = 'minor') => {
    const file = project.write('../report.json', report)
    const script = join(process.cwd(), 'action/render-pr-body.mjs')
    const { stdout, stderr } = spawnSync(process.execPath, [script, file], {
      cwd: project.root,
      env: { ...process.env, TARGET: target },
      encoding: 'utf8',
    })
    expect(stderr).toBe('')
    return stdout
  }

  /** The run of the Action, and the checks that hold for every pull request. */
  const upgrade = async (
    files: Record<string, unknown>,
    {
      target = 'minor',
      flags = [],
      ...endpoint
    }: AdvisoryEndpointOptions & { target?: string; flags?: string[] } = {}
  ) => {
    project.reset(files)
    const args = ['--apply', '--target', target, '--json', ...flags]
    const { stdout, stderr, exitCode } = await project.inup(args, endpoint)
    expect(exitCode, stderr).toBe(0)
    const report = JSON.parse(stdout) as HeadlessReport
    const body = render(report, target)
    expectSameCounts(body, report)
    expect(strangersIn(body)).toEqual([])
    expect(body.length).toBeLessThanOrEqual(65_536)
    for (const seed of [1, 2, 3]) expect(render(shuffled(report, seed), target)).toBe(body)
    return { report, body }
  }

  const workspace = (members: Record<string, unknown>, root: object = {}) => ({
    'package.json': { name: 'root', private: true, workspaces: ['packages/*'], ...root },
    ...Object.fromEntries(
      Object.entries(members).map(([name, dependencies]) => [
        `packages/${name}/package.json`,
        typeof dependencies === 'string' ? dependencies : { name, dependencies },
      ])
    ),
  })

  describe.each(['minor', 'patch', 'latest'])('with target %s', (target) => {
    const dependencies = { all: '^1.0.0', major: '^1.0.0', tilde: '~1.2.3', below: '0.2.3' }

    it.each([
      ['', []],
      [' and exact versions', ['--save-exact']],
    ])(
      'names the versions that were written%s, and no others',
      async (_, flags) => {
        const { body } = await upgrade(
          { 'package.json': { name: 'app', dependencies } },
          { target, flags }
        )
        const written = JSON.parse(project.read('package.json')).dependencies
        const changed = Object.entries(dependencies).filter(
          ([name, from]) => written[name] !== from
        )
        expect(changed.length).toBeGreaterThan(1)
        expect(appliedIn(body).sort()).toEqual(
          changed.map(([name, from]) => `${name} ${from} → ${written[name]}`).sort()
        )

        const breaking = sectionIn(body, '✅ Applied in this PR').filter((line) =>
          line.includes('⚠️ **major**')
        )
        expect(breaking).toHaveLength(target === 'latest' ? 3 : 0)
        const left = sectionIn(body, '⏭️ Bigger updates than inup makes by default (not applied)')
        expect(left.filter((line) => line.startsWith('- '))).toHaveLength(
          target === 'latest' ? 0 : 4
        )
      },
      SLOW
    )
  })

  it.each([
    ['patch', '`1.0.1`'],
    ['minor', '`1.1.0`'],
  ])(
    'says nothing about ranges that is untrue of an exact version or of >=, with target %s',
    async (target, written) => {
      const manifest = {
        name: 'app',
        dependencies: { all: '1.0.0' },
        peerDependencies: { [MANY[0]]: '>=1.0.0' },
      }
      const { body, report } = await upgrade({ 'package.json': manifest }, { target })
      // 1.1.0 is not in 1.0.0, and 2.0.0 is in >=1.0.0.
      expect(body).not.toMatch(/declared range|in range|outside/i)
      expect(report.summary.major).toBe(2)
      expect(countsIn(body)).toHaveProperty('with a bigger update than inup makes by default', 2)
      expect(sectionIn(body, 'Updates')).toEqual([
        '| Package | Current | Small update | Latest | Type | Applied | Major? | Security |',
        '|---|---|---|---|---|---|---|---|',
        `| \`all\` | \`1.0.0\` | \`1.1.0\` | \`2.0.0\` | dependencies | ✅ ${written} | ⚠️ yes | — |`,
        '| `many-package-000` | `>=1.0.0` | `1.10.0` | `2.0.0` | peerDependencies | — | ⚠️ yes | — |',
      ])
      const bigger = '⏭️ Bigger updates than inup makes by default (not applied)'
      expect(sectionIn(body, bigger).slice(2)).toEqual([
        '- `all` (current `1.0.0`) → **`2.0.0`** (dependencies) — ⚠️ **major**',
        '- `many-package-000` (current `>=1.0.0`) → **`2.0.0`** (peerDependencies) — ⚠️ **major**',
      ])
    },
    SLOW
  )

  it(
    'says of an upgrade that --verify put back which version was tried',
    async () => {
      const files = { 'package.json': { name: 'app', dependencies: { all: '^1.0.0' } } }
      const works = `node -e "process.exit(require('./package.json').dependencies.all === '^1.0.0' ? 0 : 1)"`
      for (const [target, version] of [
        ['minor', '`1.1.0`'],
        ['patch', 'the newest patch release'],
        ['latest', '`2.0.0`'],
      ]) {
        const { body } = await upgrade(files, { target, flags: ['--verify', works] })
        expect(appliedIn(body)).toEqual([])
        expect(body).toContain('### ↩️ Reverted: fails `node -e ')
        expect(body).toContain(
          `| Package | Current | Tried |\n|---|---|---|\n| \`all\` | \`^1.0.0\` | ${version} |\n`
        )
      }
    },
    SLOW
  )

  it(
    'names what inup does not offer, and the fix among it',
    async () => {
      const dependencies = { unreleased: '^1.0.0', given: '^1.0.0' }
      const { body, report } = await upgrade({ 'package.json': { name: 'app', dependencies } })
      expect(report.notOffered.map(({ name }) => name).sort()).toEqual(['given', 'unreleased'])
      expect(body).not.toContain('Everything is up to date')
      expect(sectionIn(body, '🚫 Newer versions that inup does not offer')).toEqual([
        `- \`given\` \`1.1.0\` (current \`^1.0.0\`): deprecated: \`${MARK} @octocat\``,
        "- `unreleased` `1.1.0` (current `^1.0.0`): above the registry's latest tag (`1.0.0`)",
      ])
      expect(body).toContain(
        "| `1.1.0` fixes it, but inup does not offer it, because it is above the registry's latest tag (`1.0.0`) |"
      )
    },
    SLOW
  )

  describe('in a workspace whose packages disagree', () => {
    it(
      'has one line for a package, with every range and the vulnerability of one of them',
      async () => {
        const members = Array.from({ length: 10 }, (_, i) => [
          `m${i}`,
          { left: i === 4 ? '^1.0.0' : '^1.2.0' },
        ])
        const { body, report } = await upgrade(workspace(Object.fromEntries(members)))
        expect(report.summary).toMatchObject({ outdated: 10, vulnerable: 1, applied: 10 })
        expect(body).toContain('**10** outdated (**1** different package(s))')
        expect(countsIn(body)).toMatchObject({ 'fixed in this PR': 1 })
        expect(appliedIn(body)).toEqual(['left ^1.0.0, ^1.2.0 → ^1.3.0'])
        expect(sectionIn(body, 'Updates').slice(2)).toEqual([
          '| `left` | `^1.0.0`, `^1.2.0` | `1.3.0` | `2.0.0` | dependencies | ✅ `^1.3.0` | ⚠️ yes | 🟢 fixed in this PR |',
        ])
        expect(sectionIn(body, '🔒 Security')).toEqual([
          '- `left` `^1.0.0` — 2 advisory(ies), highest 🟣 critical — 🟢 fixed in this PR',
          '  - `GHSA-aaaa-bbbb-1001` ([GHSA-aaaa-bbbb-1001](https://github.com/advisories/GHSA-aaaa-bbbb-1001), 🟣 critical, affects `<1.2.0`) — cleared in this PR',
          '  - `GHSA-aaaa-bbbb-1002` ([GHSA-aaaa-bbbb-1002](https://github.com/advisories/GHSA-aaaa-bbbb-1002), 🟡 low, affects `<1.0.1`) — cleared in this PR',
        ])
      },
      SLOW
    )

    it(
      'keeps what was written apart from what was not',
      async () => {
        // To the same newest version, but only one of them has something to upgrade.
        const { body } = await upgrade(
          workspace({ a: { left: '^1.0.0' }, b: { left: '^1.3.0' }, c: { left: '~1.2.0' } })
        )
        expect(appliedIn(body)).toEqual(['left ^1.0.0 → ^1.3.0'])
        expect(sectionIn(body, 'Updates').slice(2)).toEqual([
          '| `left` | `^1.0.0` | `1.3.0` | `2.0.0` | dependencies | ✅ `^1.3.0` | ⚠️ yes | 🟢 fixed in this PR |',
          '| `left` | `^1.3.0`, `~1.2.0` | — | `2.0.0` | dependencies | — | ⚠️ yes | — |',
        ])
      },
      SLOW
    )

    it(
      'says which range the upgrade is a major one for',
      async () => {
        const { body } = await upgrade(
          workspace({ a: { all: '^1.0.0' }, b: { all: '>=1.1.0' }, c: { below: '^0.2.3' } }),
          { target: 'latest' }
        )
        expect(sectionIn(body, '✅ Applied in this PR')).toEqual([
          '- `all` `^1.0.0`, `>=1.1.0` → `^2.0.0`, `>=2.0.0` (dependencies) — ⚠️ **major**',
          '- `below` `^0.2.3` → `^0.3.0` (dependencies) — ⚠️ **major**',
        ])

        const one = await upgrade(workspace({ a: { tilde: '~1.2.3' }, b: { tilde: '^0.9.0' } }), {
          target: 'latest',
        })
        expect(sectionIn(one.body, '✅ Applied in this PR')).toEqual([
          '- `tilde` `^0.9.0`, `~1.2.3` → `^1.9.0`, `~1.9.0` (dependencies) — ⚠️ **major** for `^0.9.0`',
        ])
      },
      SLOW
    )
  })

  it.each([
    ['patch', '^1.0.1', '🟠 `1.1.0` would fix it', ['cleared in', '`1.1.0` would', 'only `2.0.0`']],
    ['minor', '^1.1.0', '🟠 only `2.0.0` would fix it (major)', ['cleared', 'cleared', 'only']],
    ['latest', '^2.0.0', '🟢 fixed in this PR', ['cleared', 'cleared', 'cleared']],
  ])(
    'says what target %s does about a vulnerability, seen from the version it wrote',
    async (target, written, verdict, each) => {
      const { body } = await upgrade(
        { 'package.json': { name: 'app', dependencies: { half: '^1.0.0' } } },
        { target }
      )
      expect(appliedIn(body)).toEqual([`half ^1.0.0 → ${written}`])
      const [line, ...advisories] = sectionIn(body, '🔒 Security')
      // 1.1.0 still has the last of the three.
      const expected = target === 'patch' ? '🟠 only `2.0.0` would fix it (major)' : verdict
      expect(line).toBe(`- \`half\` \`^1.0.0\` — 3 advisory(ies), highest 🔴 high — ${expected}`)
      expect(advisories.map((one) => one.split(') — ')[1])).toEqual(
        each.map((start) => expect.stringContaining(start))
      )
      expect(countsIn(body)['fixed in this PR']).toBe(target === 'latest' ? 1 : undefined)
    },
    SLOW
  )

  describe('calls a vulnerability fixed only when the installed version is without it', () => {
    const OVERRIDES = (version: string) =>
      workspace({ m: { half: '^1.0.0' } }, { overrides: { half: version } })
    const verdictsIn = (body: string) =>
      sectionIn(body, '🔒 Security').map((line) => line.split(' — ').at(-1))

    it.each([
      ['1.0.0', ['1005', '1006', '1007']],
      ['1.1.0', ['1007']],
    ])(
      'not when overrides keep %s, and says so',
      async (version, open) => {
        const { body, report } = await upgrade(OVERRIDES(version), { target: 'latest' })
        expect(appliedIn(body)).toEqual(['half ^1.0.0 → ^2.0.0'])
        expect(report.outdated).toMatchObject([{ applied: '^2.0.0', installed: version }])
        expect(sectionIn(body, 'Updates').at(-1)).toMatch(
          new RegExp(`\\| 🔴 not fixed, the installed \`${version}\` has it \\|$`)
        )
        expect(verdictsIn(body)).toEqual([
          `🔴 not fixed, the installed \`${version}\` has it`,
          ...['1005', '1006', '1007'].map((id) =>
            open.includes(id)
              ? `not cleared, the installed \`${version}\` has it`
              : 'cleared in this PR'
          ),
        ])
        expect(countsIn(body)).not.toHaveProperty('fixed in this PR')
      },
      SLOW
    )

    it(
      "not when yarn.lock says that Plug'n'Play has another version",
      async () => {
        const { body, report } = await upgrade(
          {
            ...workspace({ m: { half: '^1.0.0' } }, { resolutions: { half: '1.0.0' } }),
            'npm-locked.json': { half: null },
            '.pnp.cjs': '',
            'yarn.lock':
              '"half@npm:1.0.0":\n  version: 1.0.0\n  resolution: "half@npm:1.0.0"\n\n' +
              '"m@workspace:packages/m":\n  dependencies:\n    half: "npm:^2.0.0"\n',
          },
          { target: 'latest', flags: ['--package-manager', 'npm'] }
        )
        expect(report.outdated).toMatchObject([{ applied: '^2.0.0', installed: '1.0.0' }])
        expect(verdictsIn(body)[0]).toBe('🔴 not fixed, the installed `1.0.0` has it')
      },
      SLOW
    )

    it(
      'not when nothing says which version is installed',
      async () => {
        const files = { ...OVERRIDES('1.0.0'), 'npm-locked.json': { half: null } }
        const { body, report } = await upgrade(files, { target: 'latest' })
        expect(report.outdated[0]).not.toHaveProperty('installed')
        const raised = 'declared version raised to one without it, installed version not checked'
        expect(sectionIn(body, 'Updates').at(-1)).toContain(`| 🟡 ${raised} |`)
        expect(verdictsIn(body)).toEqual([`🟡 ${raised}`, raised, raised, raised])
        expect(countsIn(body)).not.toHaveProperty('fixed in this PR')
      },
      SLOW
    )

    it(
      'not when the registry did not answer about the version that was written',
      async () => {
        const { body, report } = await upgrade(
          { 'package.json': { name: 'app', dependencies: { half: '^1.0.0' } } },
          { target: 'latest', status: (request) => (request === 0 ? 200 : 503) }
        )
        expect(report.outdated[0].advisoriesByVersion?.['2.0.0']).toBeUndefined()
        expect(verdictsIn(body)[0]).toBe('⚪ not checked whether an upgrade fixes it')
        expect(countsIn(body)).not.toHaveProperty('fixed in this PR')
      },
      SLOW
    )
  })

  it(
    'counts a vulnerable package that has no upgrade, or whose fix is held back',
    async () => {
      const dependencies = { all: '^1.0.0', stuck: '^1.0.0', waiting: '^1.0.0' }
      const { body, report } = await upgrade(
        { 'package.json': { name: 'app', dependencies } },
        { flags: ['--minimum-release-age', '10080'] }
      )
      expect(report.summary).toMatchObject({ outdated: 1, vulnerable: 2, heldFixes: 1 })
      expect(body).toContain('**2** with a known vulnerability (**2** without an upgrade).')
      expect(body).toContain('> - `waiting` `^1.0.0` → **`1.0.1`** — 1 advisory(ies), ')
      expect(body).toContain('(7d, from `--minimum-release-age`)')
      expect(body).toContain(
        ' To take it now: add `waiting@1.0.1` to `minimumReleaseAgeExclude` in the inup config file.\n'
      )
      expect(body).toContain('| `stuck` | `^1.0.0` | 1 advisory(ies), ')
    },
    SLOW
  )

  it(
    'names what could not be looked up or read',
    async () => {
      const missing = ['@acme/a', '@acme/b', '@acme/c', '@acme/d', '@acme/e', '@acme/f', '@acme/g']
      const lost = Object.fromEntries(missing.map((name) => [name, '^1.0.0']))
      const { body, report } = await upgrade(
        workspace(
          { a: { ...lost, all: '^1.0.0' }, b: { '@acme/a': '^2.0.0' }, broken: '{ "name": }' },
          { dependencies: { major: '^1.0.0' } }
        )
      )
      expect(report.summary).toMatchObject({ failed: 7, unreadable: 1 })
      expect(body).toContain(
        '> [!WARNING]\n> **7** package(s) could not be looked up, so their updates are missing here: `@acme/a`, `@acme/b`, `@acme/c`, `@acme/d`, `@acme/e` and 2 more.'
      )
      expect(body).toContain(
        '> [!WARNING]\n> **1** package.json file(s) could not be read, so nothing they declare was checked: `packages/broken/package.json`.'
      )
      expect(body.indexOf('could not be looked up')).toBeLessThan(body.indexOf('### ✅ Applied'))

      const nothing = await upgrade(workspace({ a: { stuck: '^1.0.0', '@acme/a': '1.0.0' } }))
      expect(nothing.body).not.toContain('up to date')
    },
    SLOW
  )

  it(
    'names the packages that the config ignores',
    async () => {
      const { body } = await upgrade({
        'package.json': { name: 'app', dependencies: { all: '^1.0.0', left: '^1.0.0' } },
        'inup.config.json': { ignore: ['left'] },
      })
      expect(body).toContain('\n\nNot checked, because the config ignores them: `left`.\n\n---\n')
    },
    SLOW
  )

  it(
    'quotes what an advisory, a manifest, a catalog, a folder or the config says',
    async () => {
      const verify = `node -e "0" "${EVIL.replaceAll('`', '')}"`
      const { body, report } = await upgrade({
        'package.json': { name: 'root', packageManager: 'pnpm@10.0.0' },
        'pnpm-workspace.yaml': `packages: ['packages/*']\ncatalogs:\n  ${JSON.stringify(EVIL)}:\n    all: ^1.0.0\npatchedDependencies:\n  ${JSON.stringify(`major@1.0.0`)}: ${JSON.stringify(EVIL)}\n`,
        'packages/a/package.json': {
          name: 'a',
          dependencies: { all: `catalog:${EVIL}`, strange: '^1.0.0', [EVIL]: '^1.0.0' },
        },
        'packages/b [x](evil.example) @octocat/package.json': '{',
        'inup.config.json': { verify },
      })
      // Each got as far as the report, and `upgrade` looked at what the text makes of them.
      expect(report.failed).toMatchObject([{ name: EVIL }])
      expect(report.unreadable).toHaveLength(1)
      expect(report.outdated).toMatchObject([{ catalog: EVIL }, { name: 'strange' }])
      const titles = report.outdated[1].vulnerability?.advisories.map(({ title }) => title)
      expect(titles).toEqual([EVIL, TICKS])
      expect(body.split(MARK).length).toBeGreaterThan(5)
    },
    SLOW
  )

  it(
    'fits into a pull request with hundreds of upgrades, the most important first',
    async () => {
      const half = (names: string[]) => Object.fromEntries(names.map((name) => [name, '^1.0.0']))
      const { body, report } = await upgrade(
        workspace({ a: half(MANY), b: half(MANY.slice(300)), c: { stuck: '^1.0.0' } })
      )
      expect(report.summary).toMatchObject({ outdated: 1100, applied: 1100, vulnerable: 3 })
      expect(body.length).toBeGreaterThan(60_000)
      expect(body.trimEnd()).toMatch(/\[inup\]\(\S+\)\. Re-runs update this same PR\.$/)

      const [, shown] = /each list ends after \*\*(\d+)\*\* entries/.exec(body) ?? []
      const applied = sectionIn(body, '✅ Applied in this PR')
      expect(applied).toHaveLength(Number(shown) + 1)
      expect(applied[0]).toMatch(/^- `many-package-699` /)
      expect(applied.at(-1)).toBe(`- and **${700 - Number(shown)}** more`)
      expect(sectionIn(body, '🔒 Security')[0]).toMatch(/^- `many-package-699` /)
      expect(body).toContain('| `stuck` | `^1.0.0` |')
      for (const heading of ['Updates', '⏭️ Bigger updates than inup makes by default']) {
        expect(body).toContain(`### ${heading}`)
      }
    },
    SLOW
  )
})

import * as semver from 'semver'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { render } from '../../action/render-pr-body.mjs'
import type { Hole } from '../helpers/advisory-endpoint'
import {
  type CliProject,
  createCliProject,
  type RegistryPackage,
  sectionOf,
} from '../helpers/cli-project'

/**
 * Under a release-age cooldown, what each report of the built CLI says about the version that would
 * fix a known vulnerability: the text report, --json, --agent and the GitHub Action's pull request
 * made of the JSON, before and after `--apply`.
 */

type Says =
  /** The cooldown holds this version back, and it has no known vulnerability. */
  | { fix: string }
  /** It has fewer than the package now, but some: `clears` of those counted, and `adds` of its own. */
  | { part: string; clears: number; adds?: number; agent?: number }
  /** ignoreMajor and the cooldown both keep out this one, which has none. */
  | { both: string }
  /** The same, with some. */
  | { bothPart: string; clears: number; adds?: number }
  /** ignoreMajor alone keeps out this one. */
  | { ignored: string }
  /** This one is held back, and no better than what there is. */
  | { no: string }

interface Case {
  /** Newest first. The ones in `fresh` came out a day ago. */
  versions: string[]
  fresh: string[]
  /** Which versions each advisory is about. The first is the worst. */
  holes: Record<string, string>
  declared?: string
  peer?: true
  ignoreMajor?: true
  target?: 'latest' | 'patch'
  /** What node_modules has from the start, and the lockfile keeps. Null: nothing, ever. */
  installed?: string | null
  now: Says[]
  /** When --apply writes something: what it writes, and what is said then. */
  written?: string
  after?: Says[]
}

const OWN_HOLE = { A: '=1.2.0', B: '<1.2.0', C: '<1.1.0' }
const SWAP = { A: '<1.1.0', B: '=1.1.0' }
const LINE = { versions: ['1.2.0', '1.1.0', '1.0.0'], fresh: ['1.2.0'] }
const MAJOR = { versions: ['3.0.0', '2.2.1'], fresh: ['3.0.0'], declared: '^2.2.1' }

const CASES: Record<string, Case> = {
  // The held version has a vulnerability itself.
  'own-hole': {
    ...{ ...LINE, holes: OWN_HOLE },
    now: [{ part: '1.2.0', clears: 2, adds: 1 }],
    ...{ written: '^1.1.0', after: [{ no: '1.2.0' }] },
  },
  'own-hole-still-better': {
    ...{ ...LINE, holes: { ...OWN_HOLE, D: '<1.2.0' } },
    now: [{ part: '1.2.0', clears: 3, adds: 1 }],
    ...{ written: '^1.1.0', after: [{ part: '1.2.0', clears: 3, adds: 1, agent: 2 }] },
  },
  'keeps-one': {
    ...{ ...LINE, holes: { A: '<1.1.0', B: '<1.2.0', C: '<=1.2.0' } },
    now: [{ part: '1.2.0', clears: 2 }],
    ...{ written: '^1.1.0', after: [{ part: '1.2.0', clears: 2, agent: 1 }] },
  },
  'own-hole-peer': {
    ...{ ...LINE, holes: OWN_HOLE, peer: true },
    now: [{ part: '1.2.0', clears: 2, adds: 1 }],
  },
  'own-hole-latest': {
    ...{ versions: ['2.1.0', '2.0.0', '1.0.0'], fresh: ['2.1.0'], target: 'latest' },
    holes: { A: '=2.1.0', B: '<2.1.0', C: '<2.0.0' },
    now: [{ part: '2.1.0', clears: 2, adds: 1 }],
    ...{ written: '^2.0.0', after: [{ no: '2.1.0' }] },
  },
  'own-hole-patch': {
    ...{ versions: ['1.2.0', '1.0.1', '1.0.0'], fresh: ['1.2.0'], target: 'patch' },
    holes: { A: '=1.2.0', B: '<1.2.0', C: '<1.0.1' },
    now: [{ part: '1.2.0', clears: 2, adds: 1 }],
    ...{ written: '^1.0.1', after: [{ no: '1.2.0' }] },
  },
  'own-hole-installed': {
    ...{ versions: ['2.2.0', '2.1.0', '1.1.0'], fresh: ['2.2.0'], target: 'latest' },
    ...{ declared: '>=1.1.0', installed: '2.2.0', holes: { A: '<=2.2.0', B: '<2.1.0' } },
    now: [{ part: '2.2.0', clears: 1 }],
    ...{ written: '>=2.1.0', after: [{ no: '2.2.0' }] },
  },

  // What is on offer swaps one vulnerability for another.
  swap: {
    ...{ ...LINE, holes: SWAP },
    now: [{ fix: '1.2.0' }],
    ...{ written: '^1.1.0', after: [{ fix: '1.2.0' }] },
  },
  'swap-peer': { ...LINE, holes: SWAP, peer: true, now: [{ fix: '1.2.0' }] },
  'swap-latest': {
    ...{ versions: ['2.1.0', '2.0.0', '1.0.0'], fresh: ['2.1.0'], target: 'latest' },
    holes: { A: '<2.0.0', B: '=2.0.0' },
    now: [{ fix: '2.1.0' }],
    ...{ written: '^2.0.0', after: [{ fix: '2.1.0' }] },
  },
  'swap-patch': {
    ...{ versions: ['1.2.0', '1.0.1', '1.0.0'], fresh: ['1.2.0'], target: 'patch' },
    holes: { A: '<1.0.1', B: '=1.0.1' },
    now: [{ fix: '1.2.0' }],
    ...{ written: '^1.0.1', after: [{ fix: '1.2.0' }] },
  },
  // Each of the two on offer fixes what the other one has.
  'swap-between-two': {
    ...{ versions: ['2.1.0', '2.0.0', '1.1.0', '1.0.0'], fresh: ['2.1.0'] },
    holes: { A: '<1.1.0 || =2.0.0', B: '<2.0.0' },
    now: [{ fix: '2.1.0' }],
    ...{ written: '^1.1.0', after: [{ fix: '2.1.0' }] },
  },
  'swap-installed': {
    ...{ ...LINE, holes: SWAP, installed: '1.1.0' },
    now: [{ fix: '1.2.0' }],
    ...{ written: '^1.1.0', after: [{ fix: '1.2.0' }] },
  },
  'swap-nothing-installed': {
    ...{ ...LINE, holes: SWAP, installed: null },
    now: [{ fix: '1.2.0' }],
    ...{ written: '^1.1.0', after: [{ fix: '1.2.0' }] },
  },
  'swap-held-has-more': {
    ...{ ...LINE, holes: { A: '<1.1.0', B: '=1.1.0', C: '=1.2.0' } },
    now: [{ no: '1.2.0' }],
    ...{ written: '^1.1.0', after: [{ no: '1.2.0' }] },
  },

  // ignoreMajor and the cooldown both keep the fix out.
  both: { ...MAJOR, holes: { A: '<3.0.0' }, ignoreMajor: true, now: [{ both: '3.0.0' }] },
  'both-below-1': {
    ...{ versions: ['0.3.0', '0.2.1'], fresh: ['0.3.0'], declared: '^0.2.1' },
    ...{ holes: { A: '<0.3.0' }, ignoreMajor: true, now: [{ both: '0.3.0' }] },
  },
  'both-peer': {
    ...{ ...MAJOR, holes: { A: '<3.0.0' }, ignoreMajor: true, peer: true },
    now: [{ both: '3.0.0' }],
  },
  'both-installed': {
    ...{ versions: ['3.0.0', '2.2.1', '2.2.0'], fresh: ['3.0.0'], declared: '^2.2.0' },
    ...{ holes: { A: '<3.0.0' }, ignoreMajor: true, installed: '2.2.1' },
    now: [{ both: '3.0.0' }],
    ...{ written: '^2.2.1', after: [{ both: '3.0.0' }] },
  },
  'both-latest': {
    ...{ versions: ['3.0.0', '2.3.0', '2.2.1'], fresh: ['3.0.0'], declared: '^2.2.1' },
    ...{ holes: { A: '<3.0.0' }, ignoreMajor: true, target: 'latest' },
    now: [{ both: '3.0.0' }],
    ...{ written: '^2.3.0', after: [{ both: '3.0.0' }] },
  },
  'both-patch': {
    ...{ versions: ['3.0.0', '2.2.2', '2.2.1'], fresh: ['3.0.0'], declared: '^2.2.1' },
    ...{ holes: { A: '<2.2.2', B: '=2.2.2' }, ignoreMajor: true, target: 'patch' },
    now: [{ both: '3.0.0' }],
    ...{ written: '^2.2.2', after: [{ both: '3.0.0' }] },
  },
  // Of the majors that ignoreMajor rules out, one is old enough and doesn't fix it.
  'both-after-older-major': {
    ...{ versions: ['3.1.0', '3.0.0', '2.2.1'], fresh: ['3.1.0'], declared: '^2.2.1' },
    ...{ holes: { A: '<3.1.0' }, ignoreMajor: true, now: [{ both: '3.1.0' }] },
  },
  'both-before-newer-major': {
    ...{ versions: ['4.0.0', '3.0.0', '2.2.1'], fresh: ['3.0.0'], declared: '^2.2.1' },
    ...{ holes: { A: '<3.0.0 || =4.0.0' }, ignoreMajor: true, now: [{ both: '3.0.0' }] },
  },
  'both-and-one-in-range': {
    ...{ versions: ['3.0.0', '2.2.2', '2.2.1'], fresh: ['3.0.0', '2.2.2'], declared: '^2.2.1' },
    ...{ holes: { A: '<3.0.0' }, ignoreMajor: true, now: [{ both: '3.0.0' }, { no: '2.2.2' }] },
  },
  'both-and-half-in-range': {
    ...{ versions: ['3.0.0', '2.2.2', '2.2.1'], fresh: ['3.0.0', '2.2.2'], declared: '^2.2.1' },
    ...{ holes: { A: '<2.2.2', B: '<3.0.0' }, ignoreMajor: true },
    now: [{ both: '3.0.0' }, { part: '2.2.2', clears: 1 }],
  },
  'both-installed-is-fresh': {
    ...{ ...MAJOR, fresh: ['3.0.0', '2.2.1'], holes: { A: '<3.0.0' }, ignoreMajor: true },
    now: [{ both: '3.0.0' }],
  },
  'both-own-hole': {
    ...{ ...MAJOR, holes: { A: '<3.0.0', B: '<3.0.0', C: '=3.0.0' }, ignoreMajor: true },
    now: [{ bothPart: '3.0.0', clears: 2, adds: 1 }],
  },
  'both-no-fix': {
    ...{ ...MAJOR, holes: { A: '<=3.0.0' }, ignoreMajor: true, now: [{ no: '3.0.0' }] },
  },
  'ignored-and-one-in-range': {
    ...{ versions: ['3.0.0', '2.2.2', '2.2.1'], fresh: ['2.2.2'], declared: '^2.2.1' },
    ...{ holes: { A: '<3.0.0' }, ignoreMajor: true },
    now: [{ ignored: '3.0.0' }, { no: '2.2.2' }],
  },
}

/** 1.0.0 has no vulnerability, 1.1.0 has one, and 1.2.0, which has none, came out a day ago. */
const BRINGS = 'upgrade-brings-it'

const PACKAGES = Object.fromEntries(
  Object.entries({ ...CASES, [BRINGS]: { ...LINE, holes: { A: '=1.1.0' } } }).map(
    ([name, { versions, fresh }]): [string, RegistryPackage] => [
      name,
      Object.fromEntries(versions.map((v) => [v, fresh.includes(v) ? { hoursOld: 24 } : {}])),
    ]
  )
)
const SEVERITIES = ['critical', 'high', 'moderate', 'low']
const HOLES = Object.fromEntries(
  Object.entries({ ...CASES, [BRINGS]: { holes: { A: '=1.1.0' } } }).map(
    ([name, { holes }], i): [string, Hole[]] => [
      name,
      Object.entries(holes).map(([letter, range], n) => ({
        ghsa: `GHSA-${letter}`,
        severity: SEVERITIES[n],
        ranges: { [i * 10 + n]: range },
      })),
    ]
  )
)

interface Reports {
  plain: string
  json: string
  agent: string
  body: string
}

const words = ({ clears, adds = 0 }: { clears: number; adds?: number }) =>
  `fixes ${clears}${adds > 0 ? `, has ${adds} of its own` : ''}`

/** Each report says it, in its own words. */
function expectSaid(name: string, says: Says, { plain, json, agent, body }: Reports) {
  const report = JSON.parse(json)
  const [entry] = [...report.outdated, ...report.vulnerableWithoutUpdate]
  const { count, heldFix, ignoredFix } = entry.vulnerability
  const line = agent
    .split('\n')
    .find((one) => one.startsWith(`- ${name} `) && /GHSA|advisor/.test(one))
  const held = sectionOf(
    agent,
    CASES[name].peer ? 'Peer ranges, which inup never writes' : 'Vulnerable: the fix is held back'
  )

  if ('fix' in says || 'part' in says) {
    const version = 'fix' in says ? says.fix : says.part
    const { clears, adds } = 'fix' in says ? { clears: count } : says
    const some = 'fix' in says ? '' : `, ${words(says)}`
    expect(plain).toMatch(
      new RegExp(`^  ${name}  \\S+ → ${version}  \\[vuln: \\d \\w+${some}(; [^\\]]+)?\\]  pub`, 'm')
    )
    expect(heldFix).toMatchObject({ version, clears })
    expect(heldFix.adds).toBe(adds)
    expect(report.summary.heldFixes).toBe(1)
    expect(held).toContain(line)
    const does = 'fix' in says ? 'fixes it' : `fixes ${says.agent ?? clears} of them`
    expect(line).toContain(
      `; ${version} ${does}, but the release-age cooldown holds it back (6d left`
    )
    if (adds) expect(line).toContain(`${version} has a known vulnerability too: critical, GHSA-A `)
    expect(body).toMatch(
      new RegExp(`→ \\*\\*${version}\\*\\* — ${count} advisory\\(ies\\)${some}, highest`)
    )
  } else if ('both' in says || 'bothPart' in says) {
    const version = 'both' in says ? says.both : says.bothPart
    const { clears, adds } = 'both' in says ? { clears: count } : says
    const by = `${version}, which ignoreMajor and the cooldown hold back`
    expect(plain).toContain('both' in says ? `fixed by ${by}` : `${by}, ${words(says)}`)
    expect(ignoredFix).toMatchObject({ version, clears, eligibleInMinutes: 6 * 24 * 60 })
    expect(ignoredFix.adds).toBe(adds)
    if (!entry.vulnerability.heldFix && entry.reason) {
      expect(entry.reason).toBe('ignoreMajorAndCooldown')
    }
    expect(held).toContain(line)
    const does = 'both' in says ? 'fixes it' : `fixes ${clears} of them`
    expect(line).toContain(
      `; ${version} ${does}, but ignoreMajor in the config and the release-age cooldown hold it back (6d left)`
    )
    if (adds)
      expect(line).toMatch(new RegExp(`${version} has a known vulnerability too: \\w+, GHSA-`))
    const inBody = 'both' in says ? 'fixes it' : words(says)
    expect(body).toMatch(
      new RegExp(
        `${version}\\*{0,2} ${inBody},? (but )?\`ignoreMajor\` and the cooldown hold it back`
      )
    )
  } else if ('ignored' in says) {
    expect(plain).toContain(`fixed by ${says.ignored}, which ignoreMajor holds back`)
    expect(entry).toMatchObject({ reason: 'ignoreMajor', latest: says.ignored })
    expect(line).toContain(
      `; ${says.ignored} fixes it, but ignoreMajor in the config holds it back`
    )
    expect(body).toContain(`${says.ignored} fixes it, \`ignoreMajor\` holds it back`)
  } else {
    expect(heldFix?.version).not.toBe(says.no)
    expect(ignoredFix?.version).not.toBe(says.no)
    for (const text of [plain, agent, body]) {
      expect(text).not.toMatch(
        new RegExp(`→ (\\*\\*)?${says.no}|fix(ed by)? ${says.no}|${says.no} (fixes|has a fix)`)
      )
    }
  }
}

/** Whatever it is about, nothing in the reports is false. */
function expectTrue({ versions, holes, declared = '^1.0.0' }: Case, { json, ...texts }: Reports) {
  const isClean = (version: string) =>
    !Object.values(holes).some((range) => semver.satisfies(version, range))
  const newer = versions.filter((version) => semver.gt(version, declared.replace(/^\D+/, '')))
  for (const text of Object.values(texts)) {
    const all = (pattern: RegExp) => Array.from(text.matchAll(pattern), ([, version]) => version)
    const fixes = [
      ...all(/(\d+\.\d+\.\d+)\W* (?:fixes it|would fix it)/g),
      ...all(/(?:fix|fixed by) (\d+\.\d+\.\d+)/g),
    ]
    const others = [
      ...all(/(\d+\.\d+\.\d+)\W* does not fix it/g),
      ...all(/not fixed by (\d+\.\d+\.\d+)/g),
    ]
    expect(fixes.filter((version) => !others.includes(version) && !isClean(version))).toEqual([])
    expect(others.filter(isClean)).toEqual([])
    expect(text).not.toMatch(/no newer version(?! fixes)/)
    if (newer.some(isClean)) {
      expect(text).not.toMatch(/no update fixes|no version fixes|not fixed by any upgrade \|/)
    }
  }
  if (newer.some(isClean)) expect(json).not.toContain('"noFix"')
}

describe('a fix that is held back', () => {
  let cli: CliProject

  beforeAll(async () => {
    cli = await createCliProject(PACKAGES, HOLES)
  }, 60_000)
  afterAll(() => cli.close())

  const setUp = (name: string, more: Record<string, unknown> = {}) => {
    const { declared = '^1.0.0', peer, ignoreMajor, installed } = CASES[name]
    cli.reset({
      '.npmrc': `registry=${cli.registry}/\nmin-release-age=7\n`,
      'inup.config.json': ignoreMajor ? { ignoreMajor: [name] } : {},
      'package.json': {
        name: 'app',
        [peer ? 'peerDependencies' : 'dependencies']: { [name]: declared },
      },
      ...(installed === undefined ? {} : { 'npm-locked.json': { [name]: installed } }),
      ...(installed ? { [`node_modules/${name}/package.json`]: { name, version: installed } } : {}),
      ...more,
    })
  }
  /** Without the code quotes around versions, which are the same everywhere. */
  const bodyOf = (json: string) => render(JSON.parse(json)).replace(/`(\d[^`]*)`/g, '$1')

  it.each(Object.keys(CASES))(
    'is named with what it does in every report: %s',
    async (name) => {
      setUp(name)
      const check = await cli.inup(['--check'])
      const json = (await cli.inup(['--json'])).stdout
      const agent = (await cli.inup(['--agent'])).stdout
      const reports = { plain: check.stdout, json, agent, body: bodyOf(json) }
      for (const says of CASES[name].now) expectSaid(name, says, reports)
      expectTrue(CASES[name], reports)

      // Nothing to do about one that the config rules out, whatever the cooldown does.
      const { summary, vulnerableWithoutUpdate } = JSON.parse(json)
      const isFresh = vulnerableWithoutUpdate.some(
        (entry: object) => 'installedInCooldown' in entry
      )
      expect(check.exitCode).toBe(summary.outdated > 0 || summary.heldFixes > 0 || isFresh ? 1 : 0)
    },
    60_000
  )

  it.each(Object.keys(CASES))(
    'is named the same way after --apply: %s',
    async (name) => {
      const { target = 'minor', written, now, after = now } = CASES[name]
      const apply = async (...flags: string[]) => {
        setUp(name)
        const before = cli.read('package.json')
        const run = await cli.inup(['--apply', '--target', target, ...flags])
        expect(run.exitCode, run.stderr).toBe(0)
        if (written) expect(cli.read('package.json')).toContain(`"${name}": "${written}"`)
        else expect(cli.read('package.json')).toBe(before)
        return run
      }
      const json = (await apply('--json')).stdout
      const agent = (await apply('--agent')).stdout
      // What --apply says of vulnerabilities is on stderr, or in the report when it wrote nothing.
      const plain = await apply().then(({ stdout, stderr }) => (written ? stderr : stdout))
      const reports = { plain, json, agent, body: bodyOf(json) }
      for (const says of after) {
        if ('fix' in says || 'part' in says || 'no' in says) expectSaid(name, says, reports)
        else expectSaid(name, says, { ...reports, plain: (await cli.inup([])).stdout })
      }
      expectTrue(CASES[name], reports)
      // What was written never fixes everything here.
      expect(reports.body).not.toContain('🟢')

      // The next run finds the same.
      if (written) {
        const next = (await cli.inup(['--agent'])).stdout
        const verdicts = (text: string) =>
          text.match(/^## Vulnerable: .+$|\d\S+ (fixes|has a known) [^,;(]+/gm)
        expect(verdicts(next)).toEqual(verdicts(agent))
      }
    },
    60_000
  )

  it.each([
    ['', {}],
    [", as with Yarn Plug'n'Play, where node_modules says nothing", { [BRINGS]: null }],
  ])(
    'is named when the upgrade that was written brought the vulnerability%s',
    async (_, locked) => {
      cli.reset({
        '.npmrc': `registry=${cli.registry}/\nmin-release-age=7\n`,
        'package.json': { name: 'app', dependencies: { [BRINGS]: '^1.0.0' } },
        'npm-locked.json': locked,
      })
      for (const args of [['--apply', '--agent'], ['--agent']]) {
        const { stdout } = await cli.inup(args)
        expect(sectionOf(stdout, 'Vulnerable: the fix is held back')).toContain(
          '; 1.2.0 fixes it, but the release-age cooldown holds it back (6d left)'
        )
      }
    },
    60_000
  )

  it('is named for each range of a workspace by what that range has now', async () => {
    const [name, dependencies] = ['own-hole', { 'own-hole': '^1.1.0' }]
    const workspace = {
      'package.json': { workspaces: ['a'], dependencies: { [name]: '^1.0.0' } },
      'a/package.json': { name: 'a', dependencies },
    }
    setUp(name, workspace)
    const json = (await cli.inup(['--json'])).stdout
    const fixes = JSON.parse(json).heldByCooldown.map((entry: Record<string, never>) => [
      entry.current,
      (entry.vulnerability as { heldFix?: object }).heldFix,
    ])
    expect(fixes).toEqual([
      ['^1.0.0', expect.objectContaining({ version: '1.2.0', clears: 2, adds: 1 })],
      ['^1.1.0', undefined],
    ])
    const rows = (text: string) =>
      text.split('\n').filter((line) => /^- own-hole \^.+advisor/.test(line))
    const before = rows((await cli.inup(['--agent'])).stdout)
    expect(before).toHaveLength(2)
    expect(before.filter((line) => line.includes('1.2.0 fixes'))).toEqual([
      expect.stringMatching(
        /^- own-hole \^1\.0\.0 .+; 1\.2\.0 fixes 2 of them, but the release-age/
      ),
    ])
    expect((await cli.inup(['--check'])).stdout.match(/→ 1\.2\.0 /g)).toHaveLength(1)
    expect(bodyOf(json).match(/→ \*\*1\.2\.0\*\*/g)).toHaveLength(1)

    const { stdout, stderr } = await cli.inup(['--apply', '--agent'])
    expect(`${stdout}${stderr}`).not.toMatch(/1\.2\.0 fixes|→ 1\.2\.0/)
  }, 60_000)
})

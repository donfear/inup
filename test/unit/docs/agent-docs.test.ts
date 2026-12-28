import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { program } from '../../../src/cli'
import { summarizeVulnerabilities } from '../../../src/features/audit'
import { buildHeadlessReport, renderAgentReport } from '../../../src/features/headless'
import { makePackageInfo } from '../../fixtures/package-info-factory'
import { knownFor, makeAdvisory } from '../../helpers/known-advisories'

/**
 * The skill and the guides are instructions an agent follows to the letter, and nobody notices when
 * a flag they name is renamed. So every inup command they show must be one the CLI accepts.
 */
const ROOT = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf-8')

const SKILL = 'skills/inup/SKILL.md'
const PAGES = [
  SKILL,
  'AGENTS.md',
  'README.md',
  ...readdirSync(join(ROOT, 'docs/guide')).map((name) => `docs/guide/${name}`),
]

/** The inup commands in a page's code: `inup …` or `npx inup@latest …`, up to a comment or pipe. */
const commandsIn = (markdown: string) =>
  [
    ...markdown.matchAll(/(?:^|`|\$ )(?:npx )?inup(?:@latest)?((?: [^\s`#|\\]+| "[^"\n]*")+)/gm),
  ].map(([, args]) => args.trim())

describe('pages with inup commands', () => {
  const flags = new Set(program.options.flatMap(({ long, short }) => [long, short]))

  it.each(PAGES)('%s only uses flags the CLI has', (page) => {
    const unknown = commandsIn(read(page)).flatMap((command) =>
      // A quoted value may hold another command's flags.
      (command.replace(/"[^"]*"/g, '').match(/(?<=^|\s)--?[a-z][\w-]*/g) ?? []).filter(
        (flag) => !flags.has(flag) && flag !== '--help'
      )
    )
    expect(unknown).toEqual([])
  })

  it.each(PAGES)('%s only links to files that exist', (page) => {
    const links = [...read(page).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)].map(
      ([, to]) => to
    )
    const broken = links.filter((to) => !existsSync(resolve(ROOT, dirname(page), to)))
    expect(broken).toEqual([])
  })

  it('finds the commands it is meant to check', () => {
    // Guards against a silent pass: a pattern that matches nothing finds no unknown flags.
    expect(commandsIn(read(SKILL))).toEqual(
      expect.arrayContaining([
        '--agent',
        'react "@babel/*" --agent',
        '--apply --verify "npm test" --agent',
        'vite --agent --changelog',
        'vite --apply --target latest --agent',
      ])
    )
    expect(commandsIn('`inup --bogus`')).toEqual(['--bogus'])
  })
})

describe('the inup skill', () => {
  const skill = read(SKILL)
  const field = (name: string) => new RegExp(`^${name}: (.+)$`, 'm').exec(skill)?.[1] ?? ''

  it('has the front matter agents find it by', () => {
    expect(skill).toMatch(/^---\nname: /)
    expect(field('name')).toBe('inup')
    expect(field('description')).toMatch(/Use when/)
    // The limit of the Agent Skills format.
    expect(field('description').length).toBeLessThanOrEqual(1024)
  })

  it('calls things what the report calls them', () => {
    const cooldown = { minimumReleaseAge: 60, source: 'x', publishTimesAvailable: true }
    const held = {
      version: '3.0.0',
      publishedAt: '',
      ageMinutes: 1,
      eligibleInMinutes: 1,
      count: 1,
    }
    const packages = [
      makePackageInfo({ majorIgnored: true, hasMajorUpdate: false, heldByCooldown: held }),
      makePackageInfo({ type: 'peerDependencies' }),
      makePackageInfo({ isOutdated: false, lookupFailed: true }),
    ]
    const report = renderAgentReport(
      buildHeadlessReport(packages, packages.slice(0, 2), new Map(), { cooldown }),
      { root: '/repo', only: [], global: false, apply: false }
    )
    for (const term of ['Too new', 'held back by ignoreMajor', 'Peer ranges', 'Not checked']) {
      expect(report).toContain(term)
      expect(skill.toLowerCase()).toContain(term.toLowerCase())
    }
  })

  it('calls vulnerabilities that stay what the report calls them', () => {
    const vulnerable = { isOutdated: false, hasRangeUpdate: false, hasMajorUpdate: false }
    const packages = [
      makePackageInfo({ ...vulnerable, name: 'capped', majorIgnored: true }),
      makePackageInfo({ ...vulnerable, name: 'request', latestVersion: '1.0.0' }),
      makePackageInfo({ hasMajorUpdate: false }),
    ]
    const advisories = new Map([
      [packages[0], [makeAdvisory(1, '<1.1.0')]],
      [packages[1], [makeAdvisory(2, '*')]],
    ])
    const known = knownFor(packages, advisories)
    const vulnerabilities = summarizeVulnerabilities(packages, known)
    const installed = new Map(packages.map((pkg) => [pkg, undefined]))
    const report = renderAgentReport(
      buildHeadlessReport(packages, [], vulnerabilities, { known, installed }),
      { root: '/repo', only: [], global: false, apply: false }
    )
    for (const term of ['the fix is held back', 'no update fixes everything']) {
      expect(report).toContain(`## Vulnerable: ${term}\n`)
      expect(skill.toLowerCase()).toContain(`**${term}**`)
    }
    expect(skill.replace(/\n/g, ' ')).toContain('the installed 1.4.0 is not affected')
  })

  it('says what to do about a vulnerable version from within the cooldown, as the report does', () => {
    const fresh = {
      version: '1.0.0',
      publishedAt: '',
      ageMinutes: 1,
      eligibleInMinutes: 1,
      count: 1,
    }
    const pkg = makePackageInfo({
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      latestVersion: '1.0.0',
      installedInCooldown: fresh,
    })
    const known = knownFor([pkg], new Map([[pkg, [makeAdvisory(1, '*')]]]))
    const report = renderAgentReport(
      buildHeadlessReport([pkg], [], summarizeVulnerabilities([pkg], known), {
        known,
        installed: new Map([[pkg, undefined]]),
        cooldown: { minimumReleaseAge: 60, source: 'x', publishTimesAvailable: true },
      }),
      { root: '/repo', only: [], global: false, apply: false }
    )
    const words = 'version came out within the cooldown'
    expect(report).toContain(words)
    expect(skill.replace(/\s+/g, ' ')).toContain(words)
  })

  it('is what the Claude Code marketplace file installs', () => {
    const { plugins } = JSON.parse(read('.claude-plugin/marketplace.json'))
    expect(plugins).toHaveLength(1)
    expect(plugins[0].name).toBe('inup')
    expect(plugins[0].skills.map((path: string) => posix.join(path, 'SKILL.md'))).toEqual([SKILL])
  })
})

describe('docs/guide/agents.md', () => {
  it('shows a report inup prints', () => {
    const sample =
      /```\n(# inup report\n[\s\S]+?)\n```/.exec(read('docs/guide/agents.md'))?.[1] ?? ''
    const inFiles = (count: number, overrides: Parameters<typeof makePackageInfo>[0]) =>
      Array.from({ length: count }, (_, i) =>
        makePackageInfo({ ...overrides, packageJsonPath: `/repo/${i}/package.json` })
      )
    const inRange = { hasMajorUpdate: false }
    const undici = makePackageInfo({
      ...inRange,
      name: 'undici',
      currentVersion: '^7.10.0',
      rangeVersion: '7.11.0',
      latestVersion: '7.11.0',
    })
    const outdated = [
      undici,
      ...inFiles(12, {
        ...inRange,
        name: 'zod',
        currentVersion: '^4.1.0',
        rangeVersion: '4.3.6',
        latestVersion: '4.3.6',
      }),
      ...inFiles(3, {
        name: 'vite',
        currentVersion: '^7.1.0',
        rangeVersion: '^7.1.0',
        latestVersion: '8.4.6',
      }),
      makePackageInfo({ name: 'eslint', rangeVersion: '^1.0.0' }),
      ...Array.from({ length: 7 }, (_, i) => makePackageInfo({ ...inRange, name: `more-${i}` })),
    ]
    const total = [...outdated, ...inFiles(212 - outdated.length, { isOutdated: false })]
    const advisory = {
      id: 1,
      title: 'Denial of service in undici',
      severity: 'moderate' as const,
      url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
      vulnerable_versions: '<7.10.1',
    }
    const known = knownFor(total, new Map([[undici, [advisory]]]))
    const installed = new Map([[undici, undefined]])
    const vulnerabilities = summarizeVulnerabilities(total, known, installed)

    const report = renderAgentReport(
      buildHeadlessReport(total, outdated, vulnerabilities, { known, installed }),
      { root: '/repo', only: [], global: false, apply: false }
    ).split('\n')

    // The page leaves lines out, but shows none that inup wouldn't print.
    expect(sample.split('\n').filter((line) => !report.includes(line))).toEqual([])
    expect(sample.split('\n').length).toBeGreaterThan(15)
  })
})

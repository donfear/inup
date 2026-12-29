import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import type { HeadlessVulnerability } from '../../../src/features/audit'
import type { HeadlessReport, HeadlessReportEntry } from '../../../src/features/headless'
import { describeNotOffered } from '../../../src/shared/offers'
import type { NotOffered, NotOfferedFix } from '../../../src/shared/types'
import { codeSpan } from '../../../src/shared/untrusted-text'
import { isBreakingUpgrade } from '../../../src/shared/versions'
import { CODE, MARK } from '../../helpers/agent-report'
import {
  ATTACKS,
  entry as fullEntry,
  fullReport,
  type Path,
  replaced,
  textsIn,
} from '../../helpers/hostile-report'
import {
  appliedIn,
  countsIn,
  sectionIn,
  shuffled,
  strangersIn,
} from '../../helpers/pull-request-text'

/**
 * What the pull request of the GitHub Action says, whatever the report has in it. The reports here
 * are made up: test/integration/action-pull-request.test.ts has those of the real CLI.
 */

interface Options {
  target?: string
  root?: string
}
interface Script {
  render: (report: object, options?: Options) => string
  isBreaking: (from: string, to: string) => boolean
  md: (strings: TemplateStringsArray, ...values: unknown[]) => { text: string }
}
// A file:// URL, because Vite can't import an .mjs file by a relative path on Windows.
const { render, isBreaking, md } = (await import(
  pathToFileURL(join(process.cwd(), 'action/render-pr-body.mjs')).href
)) as Script

const TARGETS = ['minor', 'patch', 'latest']
const HEAD = { schemaVersion: 2, heldByCooldown: [], vulnerableWithoutUpdate: [], ignored: [] }

const entry = (overrides: Partial<HeadlessReportEntry> = {}): HeadlessReportEntry => ({
  name: 'a',
  current: '^1.0.0',
  range: '1.5.0',
  latest: '1.5.0',
  type: 'dependencies',
  packageJsonPath: '/repo/package.json',
  hasMajorUpdate: false,
  ...overrides,
})
const advisory = (id: number, overrides = {}) => ({
  id,
  title: `Hole ${id}`,
  severity: 'high' as const,
  url: `https://github.com/advisories/GHSA-${id}`,
  vulnerableVersions: '<1.5.0',
  fixedByRange: true,
  fixedByLatest: true,
  ...overrides,
})
const vulnerability = (
  advisories: Array<ReturnType<typeof advisory>>,
  overrides: Partial<HeadlessVulnerability> = {}
): HeadlessVulnerability => ({
  count: advisories.length,
  highestSeverity: 'high',
  fixedByRange: advisories.every((one) => one.fixedByRange),
  fixedByLatest: advisories.every((one) => one.fixedByLatest),
  advisories,
  ...overrides,
})
const reportOf = (outdated: HeadlessReportEntry[], more: object = {}) => ({
  ...HEAD,
  summary: {
    total: outdated.length,
    outdated: outdated.length,
    major: outdated.filter((one) => one.hasMajorUpdate).length,
    vulnerable: outdated.filter((one) => one.vulnerability).length,
    applied: outdated.filter((one) => one.applied).length,
  },
  outdated,
  ...more,
})
/** As an inup writes it that doesn't say what it wrote yet. */
const oldReportOf = (outdated: HeadlessReportEntry[]) => {
  const { summary, ...report } = reportOf(outdated)
  const { applied: _, ...rest } = summary
  return { ...report, summary: rest }
}
const cellsIn = (body: string, heading: string) =>
  sectionIn(body, heading)
    .filter((line) => line.startsWith('| `'))
    .map((line) => line.split(' | ').map((cell) => cell.replace(/^\| | \|$/g, '')))

describe('text from strangers in the pull request', () => {
  it('finds what it looks for', () => {
    // Guards against a silent pass.
    const head = '| A | B |\n|---|---|\n'
    const bad = [
      MARK,
      `- \`a\` ${MARK}`,
      '[a](b)',
      '[GHSA-1](https://github.com/advisories/GHSA-2)',
      'hello @octocat',
      'A https://example.com',
      'A <b>',
      'A `b',
      'A\u200bb',
      '- # a',
      '1. a',
      '# a',
    ]
    for (const line of bad) expect(strangersIn(line), line).toEqual([line])
    expect(strangersIn(`${head}| \`a|b\` | c |`)).toEqual(['| `a|b` | c |'])
    const good = `### ✅ Fine\n\n${head}| \`${MARK}\\|@b\` | c |\n\n- \`\`${MARK} \` <b>\`\`: [GHSA-1](https://github.com/advisories/GHSA-1)\n> - A.`
    expect(strangersIn(good)).toEqual([])
  })

  // The same field of every entry at once: each entry shows other fields. Not so for names, which
  // decide what is one line.
  const fields = new Map<string, Path[]>()
  for (const path of textsIn(fullReport())) {
    const [last] = path.slice(-1)
    const field = path.filter((key) => last === 'name' || typeof key === 'string').join('.')
    fields.set(field, [...(fields.get(field) ?? []), path])
  }

  it.each([...fields])('%s is quoted wherever it is shown', (_, paths) => {
    for (const [attack, text] of Object.entries(ATTACKS)) {
      const attacked = paths.reduce((value, path) => replaced(value, path, text), fullReport())
      const { applied: _, ...summary } = attacked.summary
      for (const report of [attacked, { ...attacked, summary }]) {
        const bodies = TARGETS.map((target) => render(report, { target, root: '/repo' }))
        expect(bodies.flatMap(strangersIn), attack).toEqual([])
      }
    }
  })

  // The sentence about taking a held version early is not quoted whole: it has words of its own and
  // names between them. Here a stranger writes each name, and more around them.
  it('is quoted in the sentence about taking a held version early', () => {
    const bodyWith = (takeEarly: string) => {
      // A copy: the reports share the held fix.
      const report = structuredClone(fullReport())
      const [held] = report.vulnerableWithoutUpdate.flatMap(
        (one) => one.vulnerability.heldFix ?? []
      )
      held.takeEarly = takeEarly
      const body = render(report, { root: '/repo' })
      expect(body).toContain(' To take it now: ')
      return body
    }
    for (const [attack, text] of Object.entries(ATTACKS)) {
      const [name, word] = [text.replaceAll('"', ''), text.replace(/[\s"]/g, '')]
      for (const takeEarly of [
        `add "${name}" to key in ${word}`,
        `add "a" to ${MARK} in file and "${name}" to ${MARK} in ${word}`,
        `add "a" to key in ${word} and "b" to key in the inup config file`,
        `add "a" to key in file, then ${text}`,
        `add "a" to key in file and ${text}`,
        `add "a" to ${text} in file`,
        `add "a" to key in ${text}`,
        `${text} add "a" to key in file`,
      ]) {
        expect(strangersIn(bodyWith(takeEarly)), `${attack}: ${takeEarly}`).toEqual([])
      }
    }
  })

  it('is quoted when the text is cut short, too', () => {
    const [text] = Object.values(ATTACKS)
    const all = textsIn(fullReport()).reduce(
      (value, path) => replaced(value, path, `${text}${path.join()}`),
      fullReport()
    )
    const filler = Array.from({ length: 900 }, (_, i) => fullEntry({ name: `filler-${i}` }))
    const body = render({ ...all, outdated: [...all.outdated, ...filler] })
    expect(body).toContain('> GitHub limits the length of this text')
    expect(strangersIn(body)).toEqual([])
  })

  it('is quoted as the reports of the CLI quote it', () => {
    const runs = [3, 9, 10, 79].map((length) => `a${'`'.repeat(length)}b`)
    for (const text of [
      'a',
      '`',
      '``a',
      'a`b``c',
      'a `',
      '@a/b',
      '<b>',
      '[a](b)',
      'a|b',
      ...runs,
    ]) {
      expect(md`${text}`.text).toBe(codeSpan(text))
    }
  })

  it('stays in its quotes wherever it is cut', () => {
    for (let length = 1; length <= 600; length++) {
      for (const before of ['', 'x'.repeat(420), 'x'.repeat(499), '\u200b'.repeat(70)]) {
        const line = md`${`${before}${'`'.repeat(length)} [a](https://evil.example) @octocat`}`.text
        expect(line.replace(CODE, ''), `${length} backticks`).toBe('')
      }
    }
  })

  it('shows what a person would not see, says when there is nothing, and is never endless', () => {
    expect(md`${'a\nb\u200bc\u202e'}`.text).toBe('`a\\u{a}b\\u{200b}c\\u{202e}`')
    expect(md`${''} ${'  '}`.text).toBe('`""` `"  "`')
    expect(md`${'x'.repeat(10_000)}`.text).toBe(`\`${'x'.repeat(500)}…\``)
    // Not through the middle of a character.
    expect(md`${`${'x'.repeat(499)}😀😀`}`.text).toBe(`\`${'x'.repeat(499)}…\``)
  })

  it('links to advisories of GitHub, and shows any other address as text', () => {
    const urls = [
      'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
      'https://npm.acme.example/advisories/1',
      'https://github.com/advisories/GHSA-1) [y](https://evil.example',
    ]
    const advisories = urls.map((url, id) => advisory(id, { url, title: `T${id}` }))
    const body = render(reportOf([entry({ vulnerability: vulnerability(advisories) })]))
    expect(body).toContain(`\`T0\` ([GHSA-aaaa-bbbb-cccc](${urls[0]}), `)
    expect(body).toContain(`\`T1\` (\`${urls[1]}\`, `)
    expect(body).toContain(`\`T2\` (\`${urls[2]}\`, `)
  })
})

describe('entries that say the same are one row, and none speaks for the others', () => {
  it('whatever the order of the entries is', () => {
    for (const target of TARGETS) {
      const body = render(fullReport(), { target })
      for (let seed = 1; seed <= 25; seed++) {
        expect(render(shuffled(fullReport(), seed), { target })).toBe(body)
      }
    }
  })

  it('also of names and ranges that the alphabet takes for equal', () => {
    // The second one has a character that nobody sees.
    const twins = ['^1.0.0', '^1.0.0\u200b'].flatMap((current) =>
      ['a', 'a\u200b'].map((name) => entry({ name, current, applied: '^1.5.0' }))
    )
    const body = render(reportOf(twins))
    expect(appliedIn(body)).toHaveLength(2)
    expect(render(reportOf(twins.toReversed()))).toBe(body)
  })

  /** A report with entries that agree and disagree in every way. */
  const randomReport = (seed: number) => {
    let state = seed
    const pick = <T>(values: T[]): T => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
      return values[Math.floor((state / 2_147_483_648) * values.length)]
    }
    const rarely = <T>(value: T): T | undefined => (pick([1, 2, 3, 4]) === 1 ? value : undefined)
    const outdated = Array.from({ length: pick([1, 3, 12]) }, (_, i) => {
      const [range, latest] = [pick(['1.4.0', '1.5.0']), pick(['1.5.0', '2.0.0'])]
      const known = { [range]: pick([[], [advisory(1)]]), [latest]: pick([[], [advisory(2)]]) }
      const advisories = [1, 2, 3]
        .filter(() => pick([true, false]))
        .map((id) =>
          advisory(id, {
            severity: ['low', 'high', 'critical'][id - 1],
            fixedByRange: pick([true, false]),
          })
        )
      return entry({
        name: pick(['a', 'b']),
        current: pick(['^1.0.0', '~1.0.0', '1.2.0', '^1.5.0']),
        type: pick(['dependencies', 'devDependencies', 'peerDependencies']),
        packageJsonPath: `/repo/${i}/package.json`,
        ...{ range, latest, hasMajorUpdate: latest !== range },
        ...(rarely(1) ? { catalog: 'default' } : {}),
        ...(rarely(1)
          ? { heldByPatch: 'a@1.0.0' }
          : { applied: rarely(`^${pick([range, latest])}`) }),
        ...(rarely(1) ? { auditFailed: true } : {}),
        ...(advisories.length > 0 ? { vulnerability: vulnerability(advisories) } : {}),
        ...(rarely(1) ? {} : { advisoriesByVersion: known }),
        installed: pick([undefined, '1.3.0', range, latest]),
      })
    })
    return JSON.parse(JSON.stringify(reportOf(outdated))) as HeadlessReport
  }

  it('and nothing that one of them says is lost', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const report = randomReport(seed)
      const body = render(report)
      expect(render(shuffled(report, seed)), `seed ${seed}`).toBe(body)
      expect(countsIn(body), `seed ${seed}`).toMatchObject({
        outdated: report.summary.outdated,
        'upgraded in this PR': report.summary.applied,
        'with a known vulnerability': report.summary.vulnerable,
      })
      const applied = appliedIn(body)
      const rows = cellsIn(body, 'Updates')
      const security = sectionIn(body, '🔒 Security')
        .join('\n')
        .split(/\n(?=- )/)
      for (const one of report.outdated) {
        const why = `seed ${seed}: ${JSON.stringify(one)}`
        const written = one.applied && `\`${one.applied}\``
        const isFixed = [String(one.applied).slice(1), String(one.installed)].every(
          (version) => one.advisoriesByVersion?.[version]?.length === 0
        )
        // Two that differ in what the table doesn't show, such as a patch, are two rows that look alike.
        const isShown = ([name, current, , latest, type, applied, , security]: string[]) =>
          name === `\`${one.name}\`` &&
          current.split(', ').includes(`\`${one.current}\``) &&
          latest === `\`${one.latest}\`` &&
          type.includes(one.type) &&
          type.includes('catalog') === Boolean(one.catalog) &&
          (written ? applied.includes(written) : applied === '—') &&
          (!one.auditFailed || security.includes('not checked')) &&
          (!one.vulnerability || security !== '—') &&
          // Green only when it is true for each of them.
          !(one.vulnerability && !isFixed && security.includes('🟢'))
        expect(rows.some(isShown), why).toBe(true)
        if (one.applied) {
          const lines = applied.filter((line) => line.startsWith(`${one.name} `))
          const [from, to] = [one.current, one.applied]
          const has = (line: string) => line.includes(from) && line.endsWith(`→ ${to}`)
          expect(lines.some(has), why).toBe(true)
        }
        if (!one.vulnerability) continue
        const titles = one.vulnerability.advisories.map(({ title }) => `\`${title}\``)
        const isIn = (item: string) =>
          item.startsWith(`- \`${one.name}\` `) &&
          item.split(' — ')[0].includes(`\`${one.current}\``) &&
          titles.every((title) => item.includes(title))
        expect(security.some(isIn), why).toBe(true)
      }
    }
  })

  it('shows the worst of what happens to them', () => {
    const clean = { advisoriesByVersion: { '1.5.0': [] }, applied: '^1.5.0' }
    const fixed = { ...clean, installed: '1.5.0' }
    const open = vulnerability([advisory(2, { fixedByRange: false, fixedByLatest: false })])
    // The lockfile of one of them still has a newer version than the one that was written.
    const kept = {
      installed: '1.6.0',
      advisoriesByVersion: { '1.5.0': [], '1.6.0': [advisory(2)] },
    }
    const report = reportOf([
      entry({ ...fixed, vulnerability: vulnerability([advisory(1, { severity: 'critical' })]) }),
      entry({ ...fixed, ...kept, current: '^1.2.0', vulnerability: open }),
      entry({ ...fixed, current: '^1.3.0', auditFailed: true }),
      entry({ ...fixed, current: '^1.4.0' }),
    ])
    const body = render(report)
    expect(cellsIn(body, 'Updates').map((cells) => cells.at(-1))).toEqual([
      '🔴 not fixed, the installed `1.6.0` has it, `^1.3.0` not checked',
    ])
    expect(countsIn(body)).toMatchObject({ 'with a known vulnerability': 2, 'fixed in this PR': 1 })
    expect(sectionIn(body, '🔒 Security')).toEqual([
      expect.stringMatching(/^- `a` `\^1\.0\.0`, `\^1\.2\.0` — 2 advisory\(ies\), .*🔴 not fixed/),
      expect.stringMatching(/^ {2}- `Hole 1` .+ — cleared in this PR$/),
      expect.stringMatching(/^ {2}- `Hole 2` .+ — not cleared, the installed `1\.6\.0` has it$/),
    ])
  })

  it('calls nothing fixed that it cannot tell', () => {
    const fixed = { applied: '^1.5.0', vulnerability: vulnerability([advisory(1)]) }
    const verdictOn = (more: object) =>
      cellsIn(render(reportOf([entry({ ...fixed, ...more })])), 'Updates')[0].at(-1)
    const raised = '🟡 declared version raised to one without it, installed version not checked'
    const known = { '1.5.0': [], '1.6.0': [] }
    expect(verdictOn({ advisoriesByVersion: known, installed: '1.6.0' })).toBe(
      '🟢 fixed in this PR'
    )
    expect(verdictOn({ advisoriesByVersion: known })).toBe(raised)
    // Installed, but the registry said nothing about that version.
    expect(verdictOn({ advisoriesByVersion: known, installed: '1.7.0' })).toBe(raised)
  })

  it('says of a held version what became of the same declaration', () => {
    const found = vulnerability([advisory(1)])
    const written = entry({
      ...{ applied: '^1.5.0', installed: '1.5.0' },
      vulnerability: found,
      advisoriesByVersion: { '1.5.0': [] },
    })
    const held = {
      ...{ name: 'a', current: '^1.0.0', type: 'dependencies', vulnerability: found },
      ...{ packageJsonPath: '/repo/package.json', version: '1.6.0' },
      ...{ ageMinutes: 60, eligibleInMinutes: 60, count: 1 },
    }
    const elsewhere = { ...held, packageJsonPath: '/repo/b/package.json', count: 3 }
    const rows = (heldByCooldown: object[]) =>
      cellsIn(render(reportOf([written], { heldByCooldown })), '⏳ Held by release-age cooldown')
    expect(rows([held])).toEqual([['`a`', '`1.6.0`', '1h ago', '1h', '1', '🟢 fixed in this PR']])
    const { vulnerability: _, ...safe } = elsewhere
    expect(rows([safe, held])).toEqual(rows([held, safe]))
    expect(rows([safe, held])).toEqual([
      ['`a`', '`1.6.0`', '1h ago', '1h', '3', '🟢 fixed in this PR'],
    ])
  })
})

it('counts the vulnerabilities that a held fix is for where there are most of them', () => {
  const heldFix = {
    version: '1.6.0',
    ageMinutes: 60,
    eligibleInMinutes: 60,
    takeEarly: 'x',
    adds: 0,
  }
  const held = [1, 2, 1].map((count, i) => ({
    ...{ name: 'a', current: `^1.0.${i}`, type: 'dependencies', version: '1.6.0', count: 1 },
    ...{ packageJsonPath: `/repo/${i}/package.json`, ageMinutes: 60, eligibleInMinutes: 60 },
    vulnerability: vulnerability(
      Array.from({ length: count }, (_, id) => advisory(id)),
      { heldFix: { ...heldFix, clears: count } }
    ),
  }))
  expect(render(reportOf([], { heldByCooldown: held }))).toContain(
    '> - `a` `^1.0.0`, `^1.0.1`, `^1.0.2` → **`1.6.0`** — 2 advisory(ies), highest 🔴 high, '
  )
})

describe('with a version of inup that does not say what it wrote', () => {
  const outdated = [
    entry({ name: 'both', range: '1.5.0', latest: '2.0.0', hasMajorUpdate: true }),
    entry({ name: 'major', range: '^1.0.0', latest: '2.0.0', hasMajorUpdate: true }),
    entry({ name: 'capped', range: '1.5.0', latest: '2.0.0', majorIgnored: true }),
    entry({ name: 'kept', range: '^1.0.0', latest: '2.0.0', majorIgnored: true }),
    entry({ name: 'peer', type: 'peerDependencies' }),
    entry({ name: 'patched', heldByPatch: 'patched@1.0.0' }),
    entry({ name: 'broken', revertedByVerify: 'npm test' }),
  ]

  it('works it out from the target', () => {
    expect(appliedIn(render(oldReportOf(outdated)))).toEqual([
      'both ^1.0.0 → ^1.5.0',
      'capped ^1.0.0 → ^1.5.0',
    ])
    const latest = render(oldReportOf(outdated), { target: 'latest' })
    expect(appliedIn(latest)).toEqual([
      'both ^1.0.0 → ^2.0.0',
      'major ^1.0.0 → ^2.0.0',
      'capped ^1.0.0 → ^1.5.0',
    ])
    expect(latest).not.toContain('### ⏭️')
    expect(latest).toContain(
      '| `capped` | `^1.0.0` | `1.5.0` | `2.0.0` | dependencies | ✅ `^1.5.0` | held by `ignoreMajor` | — |'
    )
  })

  it('says so when it cannot, which is with patch', () => {
    const body = render(oldReportOf(outdated), { target: 'patch' })
    expect(body).toContain('_This version of inup does not say which patch releases it wrote. ')
    expect(countsIn(body)).not.toHaveProperty('upgraded in this PR')
    expect(cellsIn(body, 'Updates').map((cells) => cells[5])).toEqual(
      outdated.map(() => 'see the diff')
    )
  })

  it('takes what the report says of the two offers for what they fix', () => {
    const found = vulnerability([advisory(1, { fixedByRange: false })])
    const [both] = outdated
    const report = oldReportOf([{ ...both, vulnerability: found }])
    expect(render(report)).toContain('| 🟠 only `2.0.0` would fix it (major) |')
    expect(render(report, { target: 'latest' })).toContain(
      '| 🟡 declared version raised to one without it, installed version not checked |'
    )
  })
})

describe('what is left out of the pull request', () => {
  it('has each package once under the reason that it is not in there', () => {
    const more = { latest: '2.0.0', hasMajorUpdate: true }
    const report = reportOf([
      entry({ name: 'patched', heldByPatch: 'patched@1.0.0', ...more }),
      entry({ name: 'broken', revertedByVerify: 'npm test', ...more }),
    ])
    const heading = '⏭️ Bigger updates than inup makes by default (not applied)'
    expect(sectionIn(render(report), heading).slice(2)).toHaveLength(2)
    expect(sectionIn(render(report, { target: 'latest' }), heading)).toEqual([])
    expect(render(report, { target: 'latest' })).toContain(
      '| `patched` | `^1.0.0` | `2.0.0` | `patched@1.0.0` |'
    )
  })

  it('says that ignoreMajor keeps out the version that would fix it', () => {
    const found = vulnerability([advisory(1, { fixedByRange: false })])
    const capped = entry({ latest: '2.0.0', majorIgnored: true, vulnerability: found })
    expect(render(reportOf([capped]))).toContain(
      ' | 🟠 only `2.0.0` would fix it (major), but `ignoreMajor` holds it back |'
    )
  })

  it('shows a file outside of the repository with its whole path', () => {
    const unreadable = ['/repo/a/package.json', '/elsewhere/package.json'].map(
      (packageJsonPath) => ({ packageJsonPath, reason: 'x' })
    )
    const body = render(reportOf([], { unreadable }), { root: '/repo' })
    expect(body).toContain('**2** package.json file(s) could not be read')
    expect(body).toContain(': `/elsewhere/package.json`, `a/package.json`.')
    expect(body).toContain('No upgrades were found.')
  })
})

const NOT_OFFERED = '🚫 Newer versions that inup does not offer'

/** A version above the registry's latest tag, which is on `tag`. */
const above = (version: string, tag = '1.5.0'): NotOffered => ({
  version,
  reason: 'aboveLatestTag',
  latestTag: tag,
})
const fixNotOffered = (version: string, more: Partial<NotOfferedFix> = {}): NotOfferedFix => ({
  ...above(version),
  clears: 1,
  ...more,
})
const bare = (text: string) => text.replaceAll('`', '')

describe('newer versions that inup does not offer', () => {
  const leftOut = (one: NotOffered, name = 'a', current = '^1.0.0') => ({
    name,
    current,
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    ...one,
  })
  const listedIn = (report: object) => sectionIn(render(report), NOT_OFFERED).map(bare)

  it('are each listed with the reason, in the words of the other reports', () => {
    const reasons = [
      'aboveLatestTag',
      'deprecated',
      'prerelease',
      'otherChannel',
      'notNewest',
    ] as const
    const all: NotOffered[] = reasons.flatMap((reason) =>
      [{}, { inCooldown: true as const }, { majorIgnored: true as const }, { deprecated: 'gone' }]
        .concat([{ inCooldown: true, majorIgnored: true, deprecated: 'gone' } as object])
        .map((more) => ({ version: '2.0.0', reason, latestTag: '1.5.0', ...more }))
    )
    for (const one of all) {
      const message = one.deprecated ? `: ${one.deprecated}` : ''
      expect(listedIn(reportOf([], { notOffered: [leftOut(one)] }))).toEqual([
        `- a 2.0.0 (current ^1.0.0): ${describeNotOffered(one)}${message}`,
      ])
    }
  })

  it('have one line for a version, with every range, in an order that is always the same', () => {
    const notOffered = [
      leftOut(above('10.0.0'), 'b'),
      leftOut(above('9.0.0'), 'b'),
      leftOut(above('2.0.0'), 'a', '~1.0.0'),
      leftOut(above('2.0.0'), 'a'),
      leftOut(above('2.0.0'), 'a'),
    ]
    const report = reportOf([], { notOffered })
    const tag = "above the registry's latest tag (1.5.0)"
    expect(listedIn(report)).toEqual([
      `- a 2.0.0 (current ^1.0.0, ~1.0.0): ${tag}`,
      `- b 9.0.0 (current ^1.0.0): ${tag}`,
      `- b 10.0.0 (current ^1.0.0): ${tag}`,
    ])
    for (const seed of [1, 2, 3]) expect(render(shuffled(report, seed))).toBe(render(report))
  })

  it('are not up to date, although there is nothing to upgrade', () => {
    const body = render(reportOf([], { notOffered: [leftOut(above('2.0.0'))] }))
    expect(body).not.toContain('Everything is up to date')
    expect(body).toContain('No upgrades were found.')
    expect(render(reportOf([], { notOffered: [] }))).toContain('Everything is up to date. 🎉')
  })

  it('are cut like every other list', () => {
    const notOffered = Array.from({ length: 3000 }, (_, i) => leftOut(above('2.0.0'), `p-${i}`))
    const body = render(reportOf([], { notOffered }))
    expect(body.length).toBeLessThanOrEqual(65_000)
    expect(sectionIn(body, NOT_OFFERED).at(-1)).toMatch(/^- and \*\*\d+\*\* more$/)
  })

  it('are quoted, whatever a registry puts into them', () => {
    const [text] = Object.values(ATTACKS)
    const hostile = {
      ...leftOut({ version: text, reason: 'aboveLatestTag', latestTag: text, deprecated: text }),
      name: text,
      current: text,
    }
    const unknown = leftOut({ version: '2.0.0', reason: text as NotOffered['reason'] }, 'z')
    for (const one of [hostile, unknown]) {
      const body = render(reportOf([], { notOffered: [one] }))
      expect(body).toContain(MARK)
      expect(strangersIn(body)).toEqual([])
    }
  })

  const found = (more: Partial<HeadlessVulnerability>) =>
    vulnerability([advisory(1, { fixedByRange: false, fixedByLatest: false })], more)
  const words = (version: string, does = 'fixes it') =>
    `${version} ${does}, but inup does not offer it, because it is above the registry's latest tag (1.5.0)`
  const stuck = (more: object = {}) => ({
    name: 'a',
    current: '^1.0.0',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    latest: '1.0.0',
    reason: 'notOffered',
    vulnerability: found({ notOfferedFix: fixNotOffered('2.0.0') }),
    ...more,
  })

  it('name the one that fixes a vulnerability without an update', () => {
    const body = render(reportOf([], { vulnerableWithoutUpdate: [stuck()] }))
    expect(body).not.toContain('Everything is up to date')
    const [row] = cellsIn(body, '🔓 Known vulnerabilities without an upgrade')
    expect(bare(row[3])).toBe(words('2.0.0'))

    const partly = found({ count: 3, notOfferedFix: fixNotOffered('2.0.0', { adds: 1 }) })
    const other = render(
      reportOf([], { vulnerableWithoutUpdate: [stuck({ vulnerability: partly })] })
    )
    expect(bare(other)).toContain(words('2.0.0', 'fixes 1, has 1 of its own'))
  })

  it('name it next to an upgrade that does not fix everything', () => {
    const open = entry({
      applied: '^1.5.0',
      vulnerability: found({ notOfferedFix: fixNotOffered('2.0.0') }),
    })
    const body = bare(render(reportOf([open])))
    expect(body).toContain(`🔴 not fixed by any upgrade on offer, ${words('2.0.0')}`)
    expect(body).toContain('— not cleared by any upgrade on offer')
    expect(body).not.toMatch(/not (fixed|cleared) by any upgrade(?! on offer)/)

    const latestDoesLess = entry({
      latest: '2.0.0',
      hasMajorUpdate: true,
      vulnerability: vulnerability(
        [advisory(1, { fixedByRange: false }), advisory(2, { fixedByRange: false })],
        { fixedByLatest: true, notOfferedFix: fixNotOffered('3.0.0', { clears: 2 }) }
      ),
    })
    expect(bare(render(reportOf([latestDoesLess])))).toContain(
      `only 2.0.0 would fix it (major), ${words('3.0.0')}`
    )
  })

  it.each([
    ['heldByCooldown', { heldFix: { version: '1.1.0', clears: 1 } }],
    ['installedInCooldown', {}],
  ])('name it in the warning about %s', (which, more) => {
    const hold = { version: '1.1.0', publishedAt: '2026-01-01T00:00:00.000Z', ageMinutes: 5 }
    const held = {
      ...hold,
      ...{ eligibleInMinutes: 5, count: 1, takeEarly: 'x' },
    }
    const open = found({
      notOfferedFix: fixNotOffered('2.0.0', { clears: 1 }),
      ...('heldFix' in more ? { heldFix: { ...held, clears: 0, adds: 1 } } : {}),
    })
    const place = stuck({ vulnerability: open })
    const report = reportOf(
      [],
      which === 'heldByCooldown'
        ? {
            vulnerableWithoutUpdate: [{ ...place, reason: 'heldByCooldown' }],
            heldByCooldown: [{ ...place, ...held }],
          }
        : { vulnerableWithoutUpdate: [{ ...place, installedInCooldown: hold }] }
    )
    const [warning] = render(report)
      .split('\n\n')
      .filter((part) => part.startsWith('> [!CAUTION]'))
    expect(bare(warning)).toContain(`${words('2.0.0')}.`)
  })

  it('keep two declarations apart when another version would fix each of them', () => {
    const held = {
      ...{ version: '1.1.0', publishedAt: '2026-01-01T00:00:00.000Z', ageMinutes: 5 },
      ...{ eligibleInMinutes: 5, count: 1, takeEarly: 'x' },
    }
    const declared = ['2.0.0', '3.0.0'].map((version, at) => ({
      ...stuck({ current: `^1.0.${at}` }),
      ...held,
      vulnerability: found({
        heldFix: { ...held, clears: 0, adds: 1 },
        notOfferedFix: fixNotOffered(version),
      }),
    }))
    const body = bare(render(reportOf([], { heldByCooldown: declared })))
    expect(body).toContain(`${words('2.0.0')}.`)
    expect(body).toContain(`${words('3.0.0')}.`)
  })

  it.each([
    ['^1.0.0', '1.5.1', true],
    ['~1.5.0', '1.5.1', true],
    ['^0.2.0', '0.2.9', true],
    ['^1.0.0', '2.0.0', false],
    ['~1.4.0', '1.5.1', false],
    ['1.0.0', '1.5.1', false],
    ['^1.6.0', '1.5.1', false],
    ['^0.2.0', '0.3.0', false],
    ['>=1.0.0', '1.5.1', false],
  ])('name a fix within %s next to the one outside it: %s is %s', (current, version, isNamed) => {
    const beyond = entry({
      current,
      latest: '3.0.0',
      hasMajorUpdate: true,
      vulnerability: vulnerability([advisory(1, { fixedByRange: false })]),
      notOffered: [{ version, reason: 'deprecated', deprecated: 'x' }],
      advisoriesByVersion: { [version]: [] },
    })
    const body = bare(render(reportOf([beyond])))
    const also = `; ${version} fixes it too, but inup does not offer it, because it is deprecated`
    if (isNamed) {
      expect(body).toContain(`🟠 3.0.0 would fix it (major)${also}`)
      expect(body).toContain('— 3.0.0 would clear it (major)')
      expect(body).not.toContain('only 3.0.0')
    } else {
      expect(body).toContain('🟠 only 3.0.0 would fix it (major)')
      expect(body).not.toContain('fixes it too')
    }
  })

  it('name the lowest of those, however the report lists them', () => {
    const beyond = entry({
      latest: '3.0.0',
      vulnerability: vulnerability([advisory(1, { fixedByRange: false })]),
      notOffered: [above('1.10.0'), above('1.9.0'), above('1.9.1+build')],
      advisoriesByVersion: { '1.10.0': [], '1.9.0': [], '1.9.1+build': [] },
    })
    const report = reportOf([beyond])
    expect(bare(render(report))).toContain('; 1.9.0 fixes it too')
    for (const seed of [1, 2, 3]) expect(render(shuffled(report, seed))).toBe(render(report))
  })

  it('name it where ignoreMajor holds back the version that is on offer otherwise', () => {
    const open = found({ fixedByLatest: true })
    const place = {
      latest: '2.0.0',
      reason: 'ignoreMajor',
      vulnerability: open,
      notOffered: [above('1.5.1', '1.0.0')],
      advisoriesByVersion: { '1.5.1': [] },
    }
    const also = `holds it back; 1.5.1 fixes it too, but inup does not offer it, because it is above the registry's latest tag (1.0.0)`
    const body = bare(render(reportOf([], { vulnerableWithoutUpdate: [stuck(place)] })))
    expect(body).toContain(`2.0.0 fixes it, ignoreMajor ${also} |`)

    const fresh = {
      ...place,
      installedInCooldown: { publishedAt: '2026-01-01T00:00:00.000Z', ageMinutes: 5 },
    }
    const warned = bare(render(reportOf([], { vulnerableWithoutUpdate: [stuck(fresh)] })))
    expect(warned).toContain(`**2.0.0** fixes it, but ignoreMajor ${also}.`)
  })

  it('do not claim a fix that nothing is known of, or that has advisories of its own', () => {
    for (const advisoriesByVersion of [undefined, {}, { '1.5.1': [advisory(2)] }]) {
      const beyond = entry({
        latest: '3.0.0',
        vulnerability: vulnerability([advisory(1, { fixedByRange: false })]),
        notOffered: [above('1.5.1')],
        advisoriesByVersion,
      })
      expect(render(reportOf([beyond]))).not.toContain('fixes it too')
    }
  })

  it('are not missed in a report of an older inup, which has none of this', () => {
    const report = JSON.parse(
      JSON.stringify(fullReport(), (key, value) =>
        key === 'notOffered' || key === 'notOfferedFix' ? undefined : value
      )
    )
    const body = render(report, { root: '/repo' })
    expect(body).not.toContain(NOT_OFFERED)
    expect(body).toContain('### Updates')
    expect(strangersIn(body)).toEqual([])
  })
})

describe('a pull request with more than GitHub takes', () => {
  const many = Array.from({ length: 900 }, (_, i) =>
    entry({
      name: `package-${i}`,
      applied: '^1.5.0',
      ...(i > 400 ? { vulnerability: vulnerability([1, 2, 3].map((id) => advisory(id))) } : {}),
    })
  )

  it('is cut to what fits, and says how much is left out of each list', () => {
    const body = render(reportOf(many))
    expect(body.length).toBeLessThanOrEqual(65_000)
    expect(body.length).toBeGreaterThan(60_000)
    const [, limit] = /each list ends after \*\*(\d+)\*\* entries/.exec(body) ?? []
    const left = 900 - Number(limit)
    expect(sectionIn(body, '✅ Applied in this PR').at(-1)).toBe(`- and **${left}** more`)
    expect(body).toContain(`|\n\nand **${left}** more\n`)
    expect(sectionIn(body, '🔒 Security').at(-1)).toBe(`- and **${499 - Number(limit)}** more`)
    // The vulnerable ones are what a reviewer has to see.
    expect(appliedIn(body)[0]).toBe('package-401 ^1.0.0 → ^1.5.0')
  })

  it('also with one package that has a thousand of everything', () => {
    const ranges = Array.from({ length: 1000 }, (_, i) =>
      entry({
        ...{ current: `^1.0.${i}`, applied: '^1.5.0' },
        vulnerability: vulnerability([advisory(i, { title: 'x'.repeat(400) })]),
      })
    )
    const body = render(reportOf(ranges))
    expect(body.length).toBeLessThanOrEqual(65_000)
    const [line, ...rest] = sectionIn(body, '🔒 Security')
    expect(line).toMatch(/^- `a` `\^1\.0\.0`, .+ and \d+ more — 1000 advisory\(ies\), /)
    expect(rest.at(-1)).toMatch(/^ {2}- and \*\*\d+\*\* more$/)
    expect(strangersIn(body)).toEqual([])
  })
})

it('calls a version a major one when the rest of inup does', () => {
  const versions = ['0.0.0', '0.0.3', '0.0.4', '0.2.3', '0.2.9', '0.3.0', '1.0.0-beta.2', '1.0.0']
  versions.push('1.9.0', '2.0.0-rc.1', '2.0.0', '10.0.0')
  for (const from of versions.flatMap((version) => [version, `^${version}`, `>=${version}`])) {
    for (const to of versions) {
      expect(isBreaking(from, to), `${from} to ${to}`).toBe(isBreakingUpgrade(from, to))
    }
  }
  expect(isBreaking('^1.0.0', 'unknown')).toBe(false)
})

it('gets the target that inup ran with', () => {
  const { inputs, runs } = parse(readFileSync(join(process.cwd(), 'action.yml'), 'utf-8'))
  const steps: Array<{ run?: string; env?: Record<string, string> }> = runs.steps
  const [cli, script] = ['--target "$TARGET"', 'render-pr-body.mjs'].map((text) =>
    steps.find(({ run }) => run?.includes(text))
  )
  expect(cli?.env?.TARGET).toMatch(/^\$\{\{ inputs\.target \}\}$/)
  expect(script?.env?.TARGET).toBe(cli?.env?.TARGET)
  expect(inputs.target.default).toBe('minor')
})

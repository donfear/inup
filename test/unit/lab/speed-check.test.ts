import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CORE_ABI_VERSION,
  configureNativeCore,
  nativeTransport,
  setRustCoreEnvironment,
} from '../../../src/shared/registry/rust-core'
import { standIn } from '../../helpers/inup-stand-in'
import { LabApp } from '../../lab/app.mts'
import {
  type Accepted,
  check,
  difference,
  type Label,
  limitFor,
  type Measurer,
  main,
  PRESETS,
  parseAccepted,
} from '../../lab/speed-check.mts'
import type { Count, Counted, CountedRun } from '../../lab/speed-counts.mts'
import { noTerminal } from '../../lab/terminal.mts'

const PROBE = fileURLToPath(new URL('../../lab/probe.cjs', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../../lab/speed-check.mts', import.meta.url))
const LAB = fileURLToPath(new URL('../../lab', import.meta.url))
const ACCEPTED = fileURLToPath(new URL('../../lab/accepted-slowdowns.json', import.meta.url))

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-check-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function program(name: string, text: string): string {
  const cli = join(home, name)
  writeFileSync(cli, text)
  return cli
}

/** Stands in for inup: reports as `--json` does. */
const reporting = (failed = 0, auditFailed = 0) =>
  program(
    `reporting-${failed}-${auditFailed}.js`,
    `console.log(JSON.stringify({ summary: { total: 1, failed: ${failed}, auditFailed: ${auditFailed} } }))`
  )

const entry: Accepted = { preset: 'huge', upTo: 30, release: '1.9.2', reason: 'reads the lockfile' }

describe('the accepted slowdowns', () => {
  it('are none in the repository that could not be read', () => {
    expect(() => parseAccepted(readFileSync(ACCEPTED, 'utf8'))).not.toThrow()
  })

  it('are read with their reasons', () => {
    const counted = { ...entry, count: 'in-a-row', mode: 'picker first', upTo: 2 }
    const fewer = { ...entry, count: 'not-asked', upTo: 3 }
    const both = [entry, { ...entry, preset: 'monorepo', mode: 'repeated' }, counted, fewer]
    expect(parseAccepted(JSON.stringify(both))).toEqual(both)
    expect(parseAccepted('[]')).toEqual([])
  })

  it.each([
    ['a list', {}],
    ['preset', [{ ...entry, preset: 'tiny' }]],
    ['mode', [{ ...entry, mode: 'second' }]],
    ['upTo', [{ ...entry, upTo: '30' }]],
    ['upTo', [{ ...entry, upTo: 10 }]],
    ['release', [{ ...entry, release: '' }]],
    ['reason', [{ ...entry, reason: '  ' }]],
    ['upto', [{ ...entry, upto: 30 }]],
    ['entry 1', [null]],
    ['count', [{ ...entry, count: 'lookups' }]],
    ['upTo', [{ ...entry, count: 'requests', upTo: 2.5 }]],
    ['upTo', [{ ...entry, count: 'requests', upTo: 0 }]],
    ['mode', [{ ...entry, mode: 'picker first' }]],
    ['mode', [{ ...entry, count: 'not-asked', mode: 'first' }]],
    ['upTo', [{ ...entry, count: 'not-asked', upTo: 0 }]],
  ])('are refused, not ignored, when %s is wrong', (what, content) => {
    expect(() => parseAccepted(JSON.stringify(content))).toThrow(what)
  })

  it('raise the limit while the release they were written for is the last one', () => {
    const limit = (release: string, accepted = [entry]) =>
      limitFor({ preset: 'huge', mode: 'first' }, 'release', release, accepted, accepted).limit
    expect(limit('1.9.2')).toBe(30)
    expect(limit('1.9.3')).toBe(10)
    expect(limit('1.9.2', [{ ...entry, preset: 'monorepo' }])).toBe(10)
    expect(limit('1.9.2', [{ ...entry, mode: 'repeated' }])).toBe(10)
    // One for a count says nothing about the time.
    expect(limit('1.9.2', [{ ...entry, count: 'requests' }])).toBe(10)
  })

  it('are for one count, and for every run of it unless they name one', () => {
    const counted: Accepted = { ...entry, count: 'in-a-row', upTo: 2 }
    const limit = (row: Parameters<typeof limitFor>[0], accepted = [counted]) =>
      limitFor(row, 'release', '1.9.2', accepted, []).reason
    expect(limit({ preset: 'huge', mode: 'first', count: 'in-a-row' })).toBe(entry.reason)
    expect(limit({ preset: 'huge', mode: 'picker repeated', count: 'in-a-row' })).toBe(entry.reason)
    expect(limit({ preset: 'huge', mode: 'first', count: 'requests' })).toBeUndefined()
    expect(limit({ preset: 'huge', mode: 'first' })).toBeUndefined()
  })

  it('count against the commit before only while it does not have them yet', () => {
    const against = (before: Accepted[]) =>
      limitFor({ preset: 'huge', mode: 'first' }, 'base', '1.9.2', [entry], before)
    expect(against([])).toEqual({ limit: 30, reason: entry.reason })
    // Merged: the commit before has it in already, and may not be slowed down by it again.
    expect(against([entry])).toEqual({ limit: 10 })
    // Also with other words for it: it is the same slowdown.
    expect(against([{ ...entry, reason: 'reads it, to tell the versions' }])).toEqual({ limit: 10 })
    expect(against([{ ...entry, upTo: 20 }])).toEqual({ limit: 30, reason: entry.reason })
  })
})

describe('the difference between two builds', () => {
  it('is the middle one of the runs that took turns', () => {
    expect(difference([110, 120, 300], [100, 100, 100])).toBeCloseTo(20)
    expect(difference([90, 90, 90], [100, 100, 100])).toBeCloseTo(-10)
  })
})

/** What each build took in one time round, in ms: the same in every run. 100 where not said. */
type Took = Partial<Record<Label, number | [first: number, repeated: number]>>

interface MadeUp {
  /** One for each time the times are measured. The last one is given again. */
  times?: Took[]
  /** The same for the counts. */
  counts?: Counted<Label>[][]
  /** What a build asked about, where that is not `react` and `lodash`. */
  asked?: Partial<Record<Label, string[]>>
}

/** Measurements that are made up, so that the judging is tested without starting anything. */
function madeUp({ times = [{}], counts = [[]], asked = {} }: MadeUp = {}): Measurer {
  let timed = 0
  let counted = 0
  return {
    async times(_, { builds, runs }) {
      const took = times[Math.min(timed++, times.length - 1)]
      const labels: Label[] = [
        'release',
        'again',
        'head',
        ...(builds.base ? ['base' as const] : []),
      ]
      const of = (run: 0 | 1) =>
        Object.fromEntries(
          labels.map((label) => {
            const ms = took[label] ?? (label === 'again' ? took.release : undefined) ?? 100
            return [label, Array(runs).fill(typeof ms === 'number' ? ms : ms[run])]
          })
        )
      const names = Object.fromEntries(
        labels.map((label) => [label, new Set(asked[label] ?? ['react', 'lodash'])])
      )
      return { times: { first: of(0), repeated: of(1) }, asked: [names] }
    },
    async counts(_, builds) {
      const round = counts[Math.min(counted++, counts.length - 1)]
      const labels = builds.map(([label]) => label)
      return round.map((row) => ({
        ...row,
        of: Object.fromEntries(labels.map((label) => [label, row.of[label]])),
      }))
    },
  }
}

const judge = (measured: Measurer, { base = true, ...options } = {}) =>
  check(
    {
      builds: { release: 'release', ...(base && { base: 'base' }), head: 'head' },
      release: '1.9.3',
      presets: ['huge'],
      runs: 3,
      accepted: [],
      acceptedBefore: [],
      native: false,
      counts: { quietMs: 1 },
      ...options,
    },
    measured
  )

/** The entries that the summary says to add. */
const suggestedBy = (summary: string): Accepted[] =>
  JSON.parse(summary.split('```json')[1].split('```')[0])
const withReasons = (entries: Accepted[]) => entries.map((one) => ({ ...one, reason: 'worth it' }))

const wanted: Accepted = { preset: 'huge', upTo: 1000, release: '1.9.3', reason: 'finds the fix' }

describe('the judging of the processor time', () => {
  it('passes a build that takes as long as the two it is compared with', async () => {
    const { failed, summary } = await judge(madeUp())
    expect(failed).toBe(false)
    expect(summary).toContain('| huge | first |')
    expect(summary).toContain('| huge | repeated |')
  })

  it.each([
    ['the release', { base: 130, head: 130 }, 'than 1.9.3, not than the commit before'],
    ['the commit before', { release: 130, head: 130 }, 'than the commit before'],
    ['both', { head: 130 }, 'than 1.9.3 and the commit before'],
  ])('fails one that is slower than %s, and says which', async (_, took, than) => {
    const { failed, summary } = await judge(madeUp({ times: [took] }))
    expect(failed).toBe(true)
    expect(summary).toContain(`| **slower** ${than} |`)
    expect(summary).toContain('accepted-slowdowns.json')
    // Only what came with earlier changes is over: not to be read as this one's doing.
    expect(summary.includes('not from this change')).toBe(than.includes('not than'))
  })

  it('says slower than the release where there is no commit before', async () => {
    const { failed, summary } = await judge(madeUp({ times: [{ head: 130 }] }), { base: false })
    expect(failed).toBe(true)
    expect(summary).toContain('| **slower** than 1.9.3 |')
    expect(summary).not.toContain('not from this change')
  })

  it('passes a row that is over the limit only the first time it is measured', async () => {
    const { failed, summary } = await judge(madeUp({ times: [{ head: 130 }, {}] }))
    expect(failed).toBe(false)
    expect(summary).toContain('+30%, again 0%')
  })

  it('suggests a limit that the higher of the two measurements stays under', async () => {
    const { summary } = await judge(madeUp({ times: [{ head: 200 }, { head: 300 }] }))
    expect(suggestedBy(summary)).toEqual([
      { preset: 'huge', upTo: 205, release: '1.9.3', reason: '' },
    ])
  })

  it('passes what was accepted, and shows why', async () => {
    const took = madeUp({ times: [{ head: 250 }] })
    const { failed, summary } = await judge(took, { accepted: [wanted] })
    expect(failed).toBe(false)
    expect(summary).toContain('accepted: finds the fix')
  })

  it('names the run in the entry it suggests when only one is over', async () => {
    const { summary } = await judge(madeUp({ times: [{ head: [100, 130] }] }))
    expect(suggestedBy(summary)).toEqual([
      { preset: 'huge', mode: 'repeated', upTo: 35, release: '1.9.3', reason: '' },
    ])
  })
})

describe('a build that is a little slower than the release', () => {
  const times = (...heads: Took['head'][]) => madeUp({ times: heads.map((head) => ({ head })) })
  const above = (summary: string) => summary.slice(0, summary.indexOf('| Project |'))

  it('says nothing about 4%', async () => {
    const { failed, warning, summary } = await judge(times(104))
    expect([failed, warning]).toEqual([false, undefined])
    expect(summary).not.toContain('**Slower than')
    expect(summary).not.toContain('again +')
  })

  it('warns about 7% that is there both times, above the table, and passes it', async () => {
    const { failed, warning, summary } = await judge(times(107))
    expect(failed).toBe(false)
    expect(warning).toBe(
      '::warning title=Slower than 1.9.3::huge first +7%25, again +7%25; huge repeated +7%25, again +7%25'
    )
    expect(above(summary)).toContain(
      '**Slower than 1.9.3**, which fails nothing: huge first +7%, again +7%; huge repeated +7%, again +7%.'
    )
    expect(summary).toContain('| +7%, again +7% |')
  })

  it('says nothing about 7% that is 1% the second time', async () => {
    const { failed, warning, summary } = await judge(times(107, 101))
    expect([failed, warning]).toEqual([false, undefined])
    expect(summary).not.toContain('**Slower than')
    expect(summary).toContain('| +7%, again +1% |')
  })

  it('fails 12% that is there both times, as before, without a warning for it', async () => {
    const { failed, warning, summary } = await judge(times(112))
    expect([failed, warning]).toEqual([true, undefined])
    expect(summary).toContain('| **slower** than 1.9.3 and the commit before |')
    expect(summary).toContain('| +12%, again +12% |')
  })

  it('warns about one that was over the limit once, and under it the second time', async () => {
    const { failed, warning } = await judge(times(130, 108))
    expect(failed).toBe(false)
    expect(warning).toContain('huge first +30%25, again +8%25')
  })

  it('warns about a slowdown that was accepted', async () => {
    const { failed, warning } = await judge(times(150), { accepted: [wanted] })
    expect(failed).toBe(false)
    expect(warning).toContain('huge first +50%25')
  })

  // 8% above the release, inside its limit, and 14% above the commit before.
  it('does not say of a row that fails against the commit before that it fails nothing', async () => {
    const took = madeUp({ times: [{ release: 100, base: 95, head: 108 }] })
    const { failed, warning, summary } = await judge(took)
    expect([failed, warning]).toEqual([true, undefined])
    expect(summary).not.toContain('which fails nothing')
  })

  it('warns about the run that passes beside one that fails', async () => {
    const took = madeUp({ times: [{ base: [95, 100], head: [108, 107] }] })
    const { failed, warning } = await judge(took)
    expect(failed).toBe(true)
    expect(warning).toBe('::warning title=Slower than 1.9.3::huge repeated +7%25, again +7%25')
  })

  it('warns from just above 5%', async () => {
    expect((await judge(times(105.5))).warning).toContain('huge first')
  })

  it('warns about nothing that is slower than the commit before only', async () => {
    const took = madeUp({ times: [{ release: 100, base: 93, head: 100 }] })
    expect((await judge(took)).warning).toBeUndefined()
  })

  it('names the three worst, and how many more there are', async () => {
    const took = madeUp({
      times: [
        [106, 109],
        [106, 109],
        [108, 107],
        [108, 107],
      ].map(([first, repeated]) => ({ head: [first, repeated] as [number, number] })),
    })
    const { warning } = await judge(took, { presets: ['huge', 'monorepo'] })
    expect(warning).toMatch(
      /::huge repeated \+9%25, again \+9%25; monorepo first \+8%25, again \+8%25; monorepo repeated \+7%25, again \+7%25; and 1 more$/
    )
  })

  /** The script itself, on measurements that are made up. */
  async function script(head: number): Promise<{ printed: string; exitCode: unknown }> {
    mkdirSync(join(home, 'release', 'dist'), { recursive: true })
    writeFileSync(join(home, 'release', 'package.json'), '{ "version": "1.9.3" }')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.stubEnv('GITHUB_STEP_SUMMARY', join(home, 'job.md'))
    const before = process.exitCode
    try {
      const cli = join(home, 'release', 'dist', 'cli.js')
      await main(
        ['--release', cli, '--head', cli, '--preset', 'huge'],
        madeUp({ times: [{ head }] })
      )
      return { printed: log.mock.calls.flat().join('\n'), exitCode: process.exitCode }
    } finally {
      process.exitCode = before
      vi.unstubAllEnvs()
      log.mockRestore()
    }
  }

  it('prints the warning on a line of its own, and ends with 0', async () => {
    const { printed, exitCode } = await script(107)
    expect(exitCode).toBe(0)
    expect(printed).toMatch(/^::warning title=Slower than 1\.9\.3::huge first \+7%25/m)
    expect(readFileSync(join(home, 'job.md'), 'utf8')).toContain('**Slower than 1.9.3**')
  })

  it('prints none for one that is not', async () => {
    const { printed, exitCode } = await script(100)
    expect(exitCode).toBe(0)
    expect(printed).not.toContain('::warning')
  })
})

const counted = (
  mode: CountedRun,
  count: Count,
  release: number,
  head: number,
  base = release
): Counted<Label> => ({ mode, count, of: { release, base, head } })

/** The cells of one row of the table of counts. */
const cells = (summary: string, mode: string) =>
  summary
    .split('\n')
    .find((line) => line.startsWith(`| huge | ${mode} |`) && !line.includes(' ms |'))
    ?.split('|')
    .slice(3, -1)
    .map((cell) => cell.trim())

describe('the judging of the counts', () => {
  const RUNS: CountedRun[] = ['first', 'repeated', 'picker first', 'picker repeated']

  it('shows them for each run, and passes two equal builds', async () => {
    const same = RUNS.flatMap((mode) => [
      counted(mode, 'requests', 3, 3),
      counted(mode, 'in-a-row', 2, 2),
      ...(mode.startsWith('picker')
        ? [counted(mode, 'screen-first', 0, 0), counted(mode, 'check-first', 0, 0)]
        : []),
    ])
    const { failed, summary } = await judge(madeUp({ counts: [same] }))
    expect(failed).toBe(false)
    expect(cells(summary, 'first')).toEqual(['3, 3 → 3', '2, 2 → 2', '', '', 'ok'])
    expect(cells(summary, 'picker repeated')).toEqual([
      '3, 3 → 3',
      '2, 2 → 2',
      'no, no → no',
      'no, no → no',
      'ok',
    ])
  })

  it.each([
    ['asks for the advisories once more', 'requests', 'first', 0, 2, 3, '2, 2 → 3, again 3'],
    ['waits for one answer more', 'in-a-row', 'repeated', 1, 1, 2, '1, 1 → 2, again 2'],
    [
      'draws before it looks up',
      'screen-first',
      'picker first',
      2,
      0,
      1,
      'no, no → yes, again yes',
    ],
    [
      'asks for a newer inup first',
      'check-first',
      'picker repeated',
      3,
      0,
      1,
      'no, no → yes, again yes',
    ],
  ] as const)('fails a build that %s', async (_, count, mode, column, before, after, cell) => {
    const rows = [counted(mode, count, before, after)]
    const { failed, summary } = await judge(madeUp({ counts: [rows] }))
    expect(failed).toBe(true)
    expect(cells(summary, mode)?.[column]).toBe(cell)
    expect(cells(summary, mode)?.at(-1)).toBe('**more** than 1.9.3 and the commit before')
    expect(summary).toContain('accepted-slowdowns.json')
  })

  it.each([
    ['the commit before', 2, 1, 'than the commit before'],
    ['the release', 1, 2, 'than 1.9.3, not than the commit before'],
  ])('fails a build that does more than %s only', async (_, release, base, than) => {
    const rows = [counted('first', 'in-a-row', release, 2, base)]
    const { failed, summary } = await judge(madeUp({ counts: [rows] }))
    expect(failed).toBe(true)
    expect(cells(summary, 'first')?.at(-1)).toBe(`**more** ${than}`)
  })

  it('passes a build that does less', async () => {
    const rows = [counted('picker first', 'in-a-row', 3, 1)]
    const { failed, summary } = await judge(madeUp({ counts: [rows] }))
    expect(failed).toBe(false)
    expect(cells(summary, 'picker first')?.at(-1)).toBe('ok')
  })

  it('counts again what is more, and passes it when it is not the second time', async () => {
    const counts = [[counted('first', 'requests', 1, 2)], [counted('first', 'requests', 1, 1)]]
    const { failed, summary } = await judge(madeUp({ counts }))
    expect(failed).toBe(false)
    expect(cells(summary, 'first')?.[0]).toBe('1, 1 → 2, again 1')
  })

  it('passes what was accepted, shows why, and refuses an entry for less', async () => {
    const counts = [[counted('first', 'requests', 1, 3)]]
    const accepted: Accepted[] = [{ ...wanted, count: 'requests', upTo: 3 }]
    const passed = await judge(madeUp({ counts }), { accepted })
    expect(passed.failed).toBe(false)
    expect(passed.summary).toContain('accepted: finds the fix')
    const tighter = [{ ...accepted[0], upTo: 2 }]
    expect((await judge(madeUp({ counts }), { accepted: tighter })).failed).toBe(true)
  })

  it('suggests the fewest entries that cover what is over, and says to add them', async () => {
    const counts = [RUNS.map((mode, index) => counted(mode, 'requests', 2, index ? 3 : 4))]
    const measured = () => madeUp({ counts, times: [{ head: [120, 140] }] })
    const presets = ['huge', 'monorepo']
    const { summary } = await judge(measured(), { presets })
    const each = (preset: string) => [
      { preset, upTo: 45, release: '1.9.3', reason: '' },
      { preset, count: 'requests', upTo: 4, release: '1.9.3', reason: '' },
    ]
    const suggested = suggestedBy(summary)
    expect(suggested).toHaveLength(4)
    expect(suggested).toEqual(expect.arrayContaining([...each('huge'), ...each('monorepo')]))
    expect(summary).toContain('add these entries to the list')
    expect(summary).toContain('keep the ones it has')
    const taken = await judge(measured(), { presets, accepted: withReasons(suggested) })
    expect(taken.failed).toBe(false)
  })
})

describe('a build that asks about fewer packages', () => {
  const fewer = () => madeUp({ asked: { head: ['react'] } })
  const skips: Accepted = {
    ...{ preset: 'huge', count: 'not-asked', upTo: 1 },
    ...{ release: '1.9.3', reason: 'leaves out its own' },
  }

  it('is not measured, and is told what entry would accept it', async () => {
    await expect(judge(fewer())).rejects.toThrow(
      'huge: this build does not ask about lodash, as the release does'
    )
    const entry = { preset: 'huge', count: 'not-asked', upTo: 1, release: '1.9.3', reason: '' }
    await expect(judge(fewer())).rejects.toThrow(JSON.stringify(entry))
  })

  it('names the advisories, and more than three as a number', async () => {
    const asked = { release: ['a', 'b', 'c', 'd', 'the advisories'], base: [], head: [] }
    await expect(judge(madeUp({ asked }))).rejects.toThrow('about a, b, c and 2 more')
    const advisories = { release: ['the advisories'], base: [], head: [] }
    await expect(judge(madeUp({ asked: advisories }))).rejects.toThrow('about the advisories')
  })

  it('names every project at once', async () => {
    const judged = judge(fewer(), { presets: ['huge', 'monorepo'] })
    await expect(judged).rejects.toThrow(/huge: this build[\s\S]*monorepo: this build/)
  })

  it('is judged with an entry that accepts it, and the summary says so', async () => {
    const { failed, summary } = await judge(fewer(), { accepted: [skips] })
    expect(failed).toBe(false)
    expect(summary).toContain('does not ask about lodash')
    expect(summary).toContain('leaves out its own')
    expect(summary).toContain('| huge | first |')
  })

  it.each([
    ['another release', { release: '1.9.2' }],
    ['another project', { preset: 'monorepo' }],
  ])('is not accepted by an entry for %s', async (_, change) => {
    const accepted = [{ ...skips, ...change }]
    await expect(judge(fewer(), { accepted })).rejects.toThrow('does not ask about lodash')
  })

  it('is not accepted when it leaves out more than the entry says', async () => {
    const two = madeUp({ asked: { head: [] } })
    await expect(judge(two, { accepted: [skips] })).rejects.toThrow('"upTo":2')
  })

  it('may not leave out more than the commit before once that has the entry', async () => {
    const both = { accepted: [skips], acceptedBefore: [skips] }
    // Merged: the commit before asks as little, and only the release asks more.
    const merged = madeUp({ asked: { base: ['react'], head: ['react'] } })
    expect((await judge(merged, both)).failed).toBe(false)
    const again = madeUp({ asked: { head: ['react'] } })
    await expect(judge(again, both)).rejects.toThrow('as the commit before does')
  })
})

const why = noTerminal()
// These start real programs, which takes longer on a slow computer.
const real = { timeout: 60_000, skip: Boolean(why) }
describe(`the speed check on programs${why && `, skipped: ${why}`}`, real, () => {
  /** One run of each, which is enough for what is not about the middle of several. */
  const run = (builds: { release: string; base?: string; head: string }, more = {}) =>
    check({
      builds,
      release: '1.9.3',
      presets: ['current'],
      runs: 1,
      accepted: [],
      acceptedBefore: [],
      native: false,
      ...more,
    })

  it('stops at a build that could not look everything up', async () => {
    const builds = { release: reporting(), head: reporting(2) }
    await expect(run(builds)).rejects.toThrow('2 lookups failed')
  })

  it('stops at a build whose audit fails', async () => {
    const builds = { release: reporting(), head: reporting(0, 3) }
    await expect(run(builds)).rejects.toThrow('3 packages could not be audited')
  })

  /** A stand-in that asks the registry of the project about these, as inup would. */
  const asking = (name: string, paths: string[]) =>
    program(
      name,
      `const { readFileSync } = require('node:fs')
       const registry = /registry=(\\S+)\\//.exec(readFileSync('.npmrc', 'utf8'))[1]
       const ask = (path) => fetch(registry + '/' + path, path.startsWith('-/')
         ? { method: 'POST', body: '{}' } : {}).then((answer) => answer.text())
       Promise.all(${JSON.stringify(paths)}.map(ask)).then(() =>
         console.log(JSON.stringify({ summary: { total: 2, failed: 0, auditFailed: 0 } })))`
    )
  const ADVISORIES = '-/npm/v1/security/advisories/bulk'

  it.each([
    ['a package', ['react', ADVISORIES], 'lodash'],
    ['the advisories', ['react', 'lodash'], 'advisories'],
  ])('sees that a build does not ask about %s', async (_, paths, missed) => {
    const release = asking('all.js', ['react', 'lodash', ADVISORIES])
    const head = asking('less.js', paths)
    await expect(run({ release, head })).rejects.toThrow(missed)
    // The other way round is more work, not less.
    await expect(run({ release: head, head: release })).resolves.toBeDefined()
  })

  it('stops at a build that ran without the native core it was to use', async () => {
    const cli = reporting()
    await expect(run({ release: cli, head: cli }, { native: true })).rejects.toThrow('native core')
  })

  it('leaves a project that asks the public registry asking it, with the native core', async () => {
    const app = await LabApp.prepare({ preset: 'release-age', native: true })
    expect(existsSync(join(app.directory, '.npmrc'))).toBe(false)
    await app.close()
  })

  it('has presets that the lab knows', async () => {
    for (const preset of PRESETS) await (await LabApp.prepare({ preset })).close()
  })

  // Far apart, so that a busy computer changes neither outcome. A slower build is measured twice
  // over: leaving out the commit before there saves a third of the runs.
  it.each([
    ['1 for a slower build', { release: 0, head: 200 }, false, 1],
    ['0 for one that is not', { release: 100, head: 0 }, true, 0],
  ])('ends with %s, and puts the table into the summary of the job', (_, ms, before, status) => {
    const installed = (name: string, took: number) => {
      const root = join(home, name)
      mkdirSync(join(root, 'dist'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "version": "1.9.3" }')
      return standIn(join(root, 'dist', 'cli.js'), { ms: took })
    }
    const release = installed('release', ms.release)
    const head = installed('head', ms.head)
    const job = join(home, 'job.md')
    const run = spawnSync(
      process.execPath,
      [
        ...[SCRIPT, '--release', release, '--head', head],
        ...(before ? ['--base', release] : []),
        ...['--preset', 'current', '--runs', '1', '--quiet', '50'],
      ],
      { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: job } }
    )
    expect(run.status, run.stderr).toBe(status)
    expect(readFileSync(job, 'utf8')).toContain('| current | repeated |')
    expect(readFileSync(job, 'utf8')).toContain('| current | picker first |')
  })

  it('ends with 2 and says what is missing, also in the summary of the job', () => {
    const link = join(home, 'linked')
    symlinkSync(LAB, link, 'junction')
    for (const script of [SCRIPT, join(link, 'speed-check.mts')]) {
      const job = join(home, 'job.md')
      rmSync(job, { force: true })
      const env = { ...process.env, GITHUB_STEP_SUMMARY: job }
      const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env })
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('--release')
      expect(readFileSync(job, 'utf8')).toContain('NOT measured')
      expect(readFileSync(job, 'utf8')).toContain('--release')
    }
  })
})

describe('the probe', () => {
  /** Runs a program under the probe, with a `dlopen` that stands in for loading the core. */
  function under(core: string, script: string, native = true) {
    const stub = program('stub.cjs', `process.dlopen = (module) => { module.exports = ${core} }`)
    const cli = program(
      'cli.js',
      `const module_ = { exports: {} }
       const load = () => (process.dlopen(module_, 'core.node'), module_.exports)
       ;(async () => { ${script} })().catch((error) => console.log(error.message))`
    )
    const report = join(home, 'probe.json')
    const run = spawnSync(process.execPath, ['--require', stub, '--require', PROBE, cli], {
      encoding: 'utf8',
      env: {
        ...{ PATH: process.env.PATH, INUP_LAB_CLI: cli, INUP_LAB_PROBE: report },
        INUP_LAB_ORIGIN: 'http://127.0.0.1:1',
        ...(native && { INUP_LAB_NATIVE: '1' }),
      },
    })
    return {
      said: run.stdout.trim(),
      isNative: JSON.parse(readFileSync(report, 'utf8')).isNative,
    }
  }

  const CORE = `{
    abiVersion: () => 3,
    decodePackument: async () => 'decoded',
    fetchPackument: async (request) => ({ kind: request.kind ?? 'success', url: request.url }),
  }`

  it('keeps the native core off unless a run asks for it', () => {
    expect(under(CORE, 'load()', false)).toEqual({
      said: 'the lab runs without the native core',
      isNative: false,
    })
  })

  it('says that inup took the core once it gets ready to fetch with it', () => {
    expect(under(CORE, 'load().abiVersion()').isNative).toBe(false)
    expect(under(CORE, 'load().fetchPackument').isNative).toBe(true)
  })

  it('takes that back when the core leaves a fetch to inup', () => {
    const script = `const core = load()
      await core.fetchPackument({ url: 'http://127.0.0.1:1/x', kind: 'fallback' })
      core.fetchPackument`
    expect(under(CORE, script).isNative).toBe(false)
  })

  it.each([
    ['takes', {}, true],
    ['turns down for its ABI', { abiVersion: () => -1 }, false],
    ['turns down for what it lacks', { decodePackument: undefined }, false],
  ])('says whether inup, as it is, %s the core', (_, change, expected) => {
    const { throughTheLab } = createRequire(import.meta.url)(PROBE)
    let taken = false
    const core = {
      abiVersion: () => CORE_ABI_VERSION,
      decodePackument: async () => '',
      fetchPackument: async () => ({}),
      cancelFetch: () => {},
      takeReceivedBytes: () => 0,
      ...change,
    }
    const load = () => throughTheLab(core, 'http://127.0.0.1:1', (is: boolean) => (taken = is))
    try {
      setRustCoreEnvironment({ load, host: { platform: 'darwin', arch: 'arm64', isMusl: false } })
      configureNativeCore({ enabled: true, download: false })
      expect(nativeTransport() !== null).toBe(expected)
      expect(taken).toBe(expected)
    } finally {
      configureNativeCore({ enabled: false })
      setRustCoreEnvironment(null)
    }
  })

  it('hears each fetch that the core is asked for', async () => {
    const { throughTheLab } = createRequire(import.meta.url)(PROBE)
    let asked = 0
    const core = { fetchPackument: async () => ({ kind: 'success' }) }
    const taken = throughTheLab(
      core,
      'http://127.0.0.1:1',
      () => {},
      () => asked++
    )
    await taken.fetchPackument({ url: 'http://127.0.0.1:1/react' })
    await taken.fetchPackument({ url: 'https://registry.npmjs.org/react' })
    expect(asked).toBe(2)
  })

  it('points what the core is asked to fetch from a public host at the lab', () => {
    const asked = (url: string) =>
      under(CORE, `console.log((await load().fetchPackument({ url: '${url}' })).url)`).said
    expect(asked('https://registry.npmjs.org/@types%2fnode')).toBe(
      'http://127.0.0.1:1/__host/registry.npmjs.org/@types%2fnode'
    )
    expect(asked('http://127.0.0.1:1/react')).toBe('http://127.0.0.1:1/react')
  })
})

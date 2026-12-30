/**
 * Fails when a build takes clearly more processor time for `--json` than the last release does, or
 * than `main` does without it, or does more of what a run waits for (speed-counts.mts). The builds
 * take turns on one machine, against the lab's registry, so that the computer they happen to run on
 * doesn't matter.
 *
 *   node test/lab/speed-check.mts --release <cli.js> --head <cli.js> [--base <cli.js>]
 *                                 [--native] [--runs 9] [--quiet 1000] [--preset <name>]...
 *
 * A row that stays more than 5% above the release, and within what passes, gets a warning.
 *
 * Exit code 0: no slower. 1: slower, or more of a count. 2: it could not be measured, which includes
 * a build that asks about fewer packages than the others do, unless that was accepted.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { LabApp } from './app.mts'
import { isMain, notMeasured } from './main.mts'
import type { LoggedRequest } from './registry.mts'
import {
  COUNTS,
  type Count,
  type Counted,
  type CountedRun,
  type CountOptions,
  countPreset,
  HEADLESS_RUNS,
  PICKER_RUNS,
  report,
} from './speed-counts.mts'

/** Many declarations, a small workspace, and a release-age cooldown: where the work has grown before. */
export const PRESETS = ['huge', 'monorepo', 'release-age']

/** Percent. Two equal builds stay within a few, the median of a handful of runs apart. */
export const LIMIT = 10

/** Percent. More than this above the release, and still passing, is warned about. Fails nothing. */
export const WARN = 5

const ACCEPTED_FILE = 'test/lab/accepted-slowdowns.json'
/** What an entry may name: a count, or how many packages a build may leave out. */
const NAMED = [...COUNTS, 'not-asked'] as const
type Named = (typeof NAMED)[number]
const OTHERS = { release: 'the release', base: 'the commit before' } as const
const MODES = HEADLESS_RUNS
type Mode = (typeof MODES)[number]
type Against = 'release' | 'base'

/** A slowdown that somebody wants, as `accepted-slowdowns.json` lists it. */
export interface Accepted {
  preset: string
  /** Left out, the processor time. */
  count?: Named
  /** Every run when left out. */
  mode?: CountedRun
  /** The percent it may be slower by, in place of the limit. Else how many there may be. */
  upTo: number
  /** The release it is compared with. Once another one is out, the entry counts no more. */
  release: string
  reason: string
}

const KEYS = ['preset', 'count', 'mode', 'upTo', 'release', 'reason']

export function parseAccepted(text: string): Accepted[] {
  const entries: unknown = JSON.parse(text)
  if (!Array.isArray(entries)) throw new Error(`${ACCEPTED_FILE} has to hold a list`)
  return entries.map((entry: Record<string, unknown> | null, index) => {
    const wrong = (what: string): never => {
      throw new Error(`${ACCEPTED_FILE}, entry ${index + 1}: ${what}`)
    }
    if (!entry || typeof entry !== 'object') return wrong('is no object')
    const unknown = Object.keys(entry).find((key) => !KEYS.includes(key))
    if (unknown) wrong(`knows no "${unknown}"`)
    const { preset, count, mode, upTo, release, reason } = entry
    if (!PRESETS.includes(preset as string)) wrong(`"preset" is one of ${PRESETS.join(', ')}`)
    if (count !== undefined && !NAMED.includes(count as Named)) {
      wrong(`"count" is one of ${NAMED.join(', ')}`)
    }
    if (mode !== undefined) {
      if (count === 'not-asked') wrong('"mode" means nothing for not-asked')
      const modes: readonly unknown[] = count === undefined ? MODES : [...MODES, ...PICKER_RUNS]
      if (!modes.includes(mode)) wrong(`"mode" is one of ${modes.join(', ')}`)
    }
    if (count !== undefined) {
      if (!Number.isInteger(upTo) || (upTo as number) < 1) wrong('"upTo" is a whole number above 0')
    } else if (typeof upTo !== 'number' || upTo <= LIMIT) wrong(`"upTo" is a number above ${LIMIT}`)
    if (typeof release !== 'string' || !release) wrong('"release" is the version compared with')
    if (typeof reason !== 'string' || !reason.trim()) wrong('"reason" says why it is worth it')
    return entry as unknown as Accepted
  })
}

interface Row {
  preset: string
  /** Left out for what is not one run's. */
  mode?: CountedRun
  count?: Named
}

export function limitFor(
  { preset, mode, count }: Row,
  against: Against,
  release: string,
  accepted: Accepted[],
  acceptedBefore: Accepted[]
): { limit: number; reason?: string } {
  // Not the reason: other words for it don't make it another slowdown.
  const same = (a: Accepted, b: Accepted) =>
    (['preset', 'count', 'mode', 'upTo', 'release'] as const).every((key) => a[key] === b[key])
  const found = accepted
    .filter((entry) => entry.release === release && entry.preset === preset)
    .filter((entry) => entry.count === count)
    .filter((entry) => !entry.mode || entry.mode === mode)
    // The commit before has it already: it is slowed down by it, or it would not be merged.
    .filter((entry) => against === 'release' || !acceptedBefore.some((old) => same(old, entry)))
    .sort((a, b) => b.upTo - a.upTo)[0]
  return found ? { limit: found.upTo, reason: found.reason } : { limit: LIMIT }
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** In percent: the middle one of the runs that were next to each other. */
export const difference = (here: number[], there: number[]) =>
  (median(here.map((value, run) => value / there[run])) - 1) * 100

export interface Builds {
  release: string
  /** The commit before. Left out, only the release is compared with. */
  base?: string
  head: string
}

export interface CheckOptions {
  builds: Builds
  /** The version of the release. */
  release: string
  presets: string[]
  runs: number
  accepted: Accepted[]
  acceptedBefore: Accepted[]
  /** Every build has to run with the native core. */
  native: boolean
  /** Left out, only the processor time is measured. */
  counts?: Omit<CountOptions, 'native'>
}

/** `again` is the release a second time: what it differs by from itself is noise. */
export type Label = 'release' | 'again' | 'base' | 'head'
type Times = Record<Mode, Partial<Record<Label, number[]>>>
/** The packages that each build asked about in one run with nothing cached. */
type Asked = Partial<Record<Label, Set<string>>>

/** How the builds are measured. The tests make measurements up to judge them. */
export interface Measurer {
  times(preset: string, options: CheckOptions): Promise<{ times: Times; asked: Asked[] }>
  counts(
    preset: string,
    builds: [Label, string][],
    options: CountOptions
  ): Promise<Counted<Label>[]>
}

async function measure(
  preset: string,
  options: CheckOptions
): Promise<{ times: Times; asked: Asked[] }> {
  const { builds, runs, native } = options
  const all: [Label, string][] = [
    ['release', builds.release],
    ['again', builds.release],
    ...(builds.base ? [['base', builds.base] as [Label, string]] : []),
    ['head', builds.head],
  ]
  const times: Times = { first: {}, repeated: {} }
  const asked: Asked[] = []
  const app = await LabApp.prepare({ preset, native })
  try {
    for (let run = 0; run < runs; run++) {
      asked.push({})
      // Who goes first changes, so that none always has the computer as another left it.
      for (const [label, cli] of run % 2 ? all.toReversed() : all) {
        app.fresh(cli)
        for (const mode of MODES) {
          const before = app.registry.requests.length
          const cpu = (await report(app, `${preset}, ${label}`, native)).cpuMs as number
          if (mode === 'first') asked[run][label] = askedOf(app.registry.requests.slice(before))
          times[mode][label] ??= []
          times[mode][label]?.push(cpu)
        }
      }
    }
  } finally {
    await app.close()
  }
  return { times, asked }
}

const ON_BUILDS: Measurer = { times: measure, counts: countPreset }

/** The packages that a run asked a registry about, and `the advisories`. */
function askedOf(requests: LoggedRequest[]): Set<string> {
  const asked = new Set<string>()
  for (const { path } of requests) {
    const at = decodeURIComponent(path).replace(
      /^\/__host\/registry\.(?:npmjs\.org|yarnpkg\.com)/,
      ''
    )
    if (at.endsWith('/advisories/bulk')) asked.add('the advisories')
    // Not a lookup: another host, or inup asking whether it is the newest.
    else if (!at.startsWith('/__host/') && at !== '/inup/latest') {
      asked.add(/^\/((?:@[^/]+\/)?[^/?]+)/.exec(at)?.[1] ?? at)
    }
  }
  return asked
}

/** The packages that another build asks about and this one does not, in any run. */
function missedBy(asked: Asked[], other: Against): string[] {
  const missed = asked.flatMap((run) =>
    [...(run[other] ?? [])].filter((name) => !run.head?.has(name))
  )
  return [...new Set(missed)]
}

/**
 * A build that asks less reads as faster, so it is not judged against one that asks it all, unless
 * that many were accepted.
 */
function judgeAsked(
  preset: string,
  asked: Asked[],
  { release, accepted, acceptedBefore }: CheckOptions
): { notes: string[]; refused?: string } {
  const notes: string[] = []
  const refused: string[] = []
  let most = 0
  for (const against of Object.keys(OTHERS) as Against[]) {
    const missed = missedBy(asked, against)
    if (missed.length === 0) continue
    most = Math.max(most, missed.length)
    const more = missed.length > 3 ? ` and ${missed.length - 3} more` : ''
    const said =
      `${preset}: this build does not ask about ${missed.slice(0, 3).join(', ')}${more}, ` +
      `as ${OTHERS[against]} does`
    const row = { preset, count: 'not-asked' } as const
    const { limit, reason } = limitFor(row, against, release, accepted, acceptedBefore)
    if (reason && missed.length <= limit) notes.push(`${said}. Accepted: ${reason}`)
    else refused.push(said)
  }
  if (refused.length === 0) return { notes }
  const entry = { preset, count: 'not-asked', upTo: most, release, reason: '' }
  return {
    notes,
    refused:
      `${refused.join('\n')}\nIf that is meant to be, add this to the list in ${ACCEPTED_FILE}, ` +
      `with its reason: ${JSON.stringify(entry)}`,
  }
}

interface Comparison {
  percent: number
  limit: number
  reason?: string
  /** The percent of the second measurement, made when the first was over the limit. */
  second?: number
}

interface Result extends Row {
  mode: Mode
  ms: Partial<Record<Label, number>>
  noise: number
  release: Comparison
  base?: Comparison
}

const isOver = (comparison: Comparison) => comparison.percent > comparison.limit
const isSlower = (comparison: Comparison) =>
  isOver(comparison) && (comparison.second ?? Number.POSITIVE_INFINITY) > comparison.limit

interface Judged {
  results: Result[]
  /** What was accepted about packages that are not asked about. */
  notes: string[]
  /** Why this project is not judged. */
  refused?: string
}

async function judgePreset(
  preset: string,
  options: CheckOptions,
  measurer: Measurer
): Promise<Judged> {
  const first = await measurer.times(preset, options)
  const { notes, refused } = judgeAsked(preset, first.asked, options)
  if (refused) return { results: [], notes, refused }
  const results = MODES.map((mode): Result => {
    const of = first.times[mode]
    const compared = (against: Against): Comparison => ({
      percent: difference(of.head as number[], of[against] as number[]),
      ...limitFor(
        { preset, mode },
        against,
        options.release,
        options.accepted,
        options.acceptedBefore
      ),
    })
    return {
      preset,
      mode,
      ms: Object.fromEntries(Object.entries(of).map(([label, all]) => [label, median(all)])),
      noise: difference(of.again as number[], of.release as number[]),
      release: compared('release'),
      ...(options.builds.base && { base: compared('base') }),
    }
  })
  // To fail or to warn takes two measurements. What is over a limit is above WARN too.
  const doubtful = results.filter(
    ({ release, base }) => release.percent > WARN || (base && isOver(base))
  )
  if (doubtful.length === 0) return { results, notes }
  const second = await measurer.times(preset, options)
  const again = judgeAsked(preset, second.asked, options)
  if (again.refused) return { results: [], notes, refused: again.refused }
  for (const result of doubtful) {
    const of = second.times[result.mode]
    result.release.second = difference(of.head as number[], of.release as number[])
    if (result.base) {
      result.base.second = difference(of.head as number[], of.base as number[])
    }
  }
  return { results, notes }
}

/** One count of this build beside that of another. */
interface Tally {
  here: number
  there: number
  /** How many it may be: what the other one does, or more where that was accepted. */
  allowed: number
  reason?: string
  /** This build's count the second time, when the first was more than allowed. */
  second?: { here: number; allowed: number }
}

interface CountResult {
  preset: string
  mode: CountedRun
  count: Count
  release: Tally
  base?: Tally
}

const isMore = (tally: Tally) => tally.here > tally.allowed
const staysMore = (tally: Tally) =>
  isMore(tally) && (!tally.second || tally.second.here > tally.second.allowed)

async function compareCounts(
  preset: string,
  options: CheckOptions,
  measurer: Measurer
): Promise<CountResult[]> {
  const { builds, native, release, accepted, acceptedBefore, counts } = options
  if (!counts) return []
  const all: [Label, string][] = [
    ['release', builds.release],
    ...(builds.base ? [['base', builds.base] as [Label, string]] : []),
    ['head', builds.head],
  ]
  const count = () => measurer.counts(preset, all, { native, ...counts })
  const tally = (row: Counted<Label>, against: Against): Tally => {
    const key = { preset, mode: row.mode, count: row.count }
    const { limit, reason } = limitFor(key, against, release, accepted, acceptedBefore)
    const [here, there] = [row.of.head as number, row.of[against] as number]
    return { here, there, allowed: reason ? Math.max(limit, there) : there, reason }
  }
  const compare = (row: Counted<Label>): CountResult => ({
    ...{ preset, mode: row.mode, count: row.count },
    release: tally(row, 'release'),
    ...(builds.base && { base: tally(row, 'base') }),
  })
  const results = (await count()).map(compare)
  const tallies = ({ release: one, base }: CountResult) => [one, ...(base ? [base] : [])]
  if (!results.some((result) => tallies(result).some(isMore))) return results
  const second = (await count()).map(compare)
  results.forEach((result, index) => {
    tallies(result).forEach((one, against) => {
      if (isMore(one)) one.second = tallies(second[index])[against]
    })
  })
  return results
}

const HEADINGS: Record<Count, string> = {
  requests: 'Advisory requests',
  'in-a-row': 'One after the other',
  'screen-first': 'Screen before the first lookup',
  'check-first': 'Newer-inup check before the first lookup',
}

/** Whether a row is over against the release, and against the commit before where there is one. */
interface Over {
  release: boolean
  base?: boolean
}

const fails = ({ release, base }: Over) => release || base === true

/** Over what, for a verdict: what came with an earlier merge is not to be read as this change's. */
function than({ release, base }: Over, version: string): string {
  if (base === undefined) return `than ${version}`
  if (release && base) return `than ${version} and the commit before`
  return release ? `than ${version}, not than the commit before` : 'than the commit before'
}

const countOver = ({ release, base }: CountResult): Over => ({
  release: staysMore(release),
  ...(base && { base: staysMore(base) }),
})

function countVerdict(of: CountResult[], version: string): string {
  const over = of.map(countOver)
  const any: Over = {
    release: over.some((one) => one.release),
    ...(over[0].base !== undefined && { base: over.some((one) => one.base) }),
  }
  if (fails(any)) return `**more** ${than(any, version)}`
  const accepted = of
    .flatMap(({ release, base }) => [release, ...(base ? [base] : [])])
    .find((one) => one.here > one.there && one.reason)
  return accepted ? `accepted: ${accepted.reason}` : 'ok'
}

function countCell({ count, release, base }: CountResult): string {
  const yesOrNo = count === 'screen-first' || count === 'check-first'
  const text = (value: number) => (yesOrNo ? (value ? 'yes' : 'no') : String(value))
  const others = [release.there, ...(base ? [base.there] : [])].map(text).join(', ')
  const again = release.second ?? base?.second
  return `${others} → ${text(release.here)}${again ? `, again ${text(again.here)}` : ''}`
}

function countLines(results: CountResult[], options: CheckOptions): string[] {
  if (results.length === 0) return []
  const before = options.builds.base !== undefined
  const rows = new Map<string, CountResult[]>()
  for (const result of results) {
    const name = `${result.preset} | ${result.mode}`
    rows.set(name, [...(rows.get(name) ?? []), result])
  }
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const columns = ['Project', 'Run', ...COUNTS.map((count) => HEADINGS[count]), 'Verdict']
  return [
    '',
    `Counted, not timed: ${options.release}${before ? ', the commit before' : ''} → this build. The ` +
      'answer to an advisory request is held until everything else has been asked for, so a ' +
      'request that comes after it has waited for it. A row where this build does more is counted ' +
      'again, and fails when it still does.',
    '',
    line(columns),
    line(columns.map(() => '---')),
    ...[...rows].map(([name, of]) => {
      const cells = COUNTS.map((count) => {
        const found = of.find((result) => result.count === count)
        return found ? countCell(found) : ''
      })
      return line([name, ...cells, countVerdict(of, options.release)])
    }),
  ]
}

const measured = (comparison?: Comparison) => [comparison?.percent ?? 0, comparison?.second ?? 0]

const percent = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(0)}%`

/** With the second measurement where the first was above `above`. */
function cell(comparison: Comparison, above = comparison.limit): string {
  const again =
    comparison.percent > above && comparison.second !== undefined
      ? `, again ${percent(comparison.second)}`
      : ''
  return `${percent(comparison.percent)}${again}`
}

const timeOver = ({ release, base }: Result): Over => ({
  release: isSlower(release),
  ...(base && { base: isSlower(base) }),
})

function verdict(result: Result, version: string): string {
  const over = timeOver(result)
  if (fails(over)) return `**slower** ${than(over, version)}`
  const { release, base } = result
  const accepted = [release, ...(base ? [base] : [])].find(
    (one) => one.percent > LIMIT && one.reason
  )
  return accepted ? `accepted: ${accepted.reason}` : 'ok'
}

/** Above WARN both times, and not failing against either. */
const isWarned = (result: Result) =>
  result.release.percent > WARN &&
  (result.release.second as number) > WARN &&
  !fails(timeOver(result))

/** The three rows to warn about that are highest both times, in one line. Empty without any. */
function worstOf(results: Result[]): string {
  const sure = ({ release }: Result) => Math.min(release.percent, release.second as number)
  const rows = results.filter(isWarned).sort((a, b) => sure(b) - sure(a))
  const named = rows
    .slice(0, 3)
    .map(
      ({ preset, mode, release }) =>
        `${preset} ${mode} ${percent(release.percent)}, again ${percent(release.second as number)}`
    )
  if (rows.length > 3) named.push(`and ${rows.length - 3} more`)
  return named.join('; ')
}

/** One row that is over, and how many an entry has to allow for it. */
interface Excess {
  preset: string
  mode: CountedRun
  count?: Count
  upTo: number
}

/** The fewest entries that cover it: one for a project and what is counted, whichever its runs. */
function entriesFor(excess: Excess[], release: string): Accepted[] {
  const groups = new Map<string, Excess[]>()
  for (const one of excess) {
    const key = `${one.preset} ${one.count}`
    groups.set(key, [...(groups.get(key) ?? []), one])
  }
  return [...groups.values()].map((group) => {
    const [{ preset, mode, count }] = group
    return {
      preset,
      ...(group.length === 1 && { mode }),
      ...(count && { count }),
      upTo: Math.max(...group.map((one) => one.upTo)),
      release,
      reason: '',
    }
  })
}

function summaryOf(
  results: Result[],
  counted: CountResult[],
  notes: string[],
  options: CheckOptions
): string {
  const { release, runs, builds } = options
  const before = builds.base !== undefined
  const columns = [
    ...['Project', 'Run', release, ...(before ? ['Commit before'] : []), 'This build'],
    ...[`Against ${release}`, ...(before ? ['Against before'] : []), 'Noise', 'Verdict'],
  ]
  const ms = (value: number | undefined) => `${Math.round(value as number)} ms`
  const rows = results.map((result) => [
    result.preset,
    result.mode,
    ms(result.ms.release),
    ...(before ? [ms(result.ms.base)] : []),
    ms(result.ms.head),
    cell(result.release, WARN),
    ...(result.base ? [cell(result.base)] : []),
    percent(result.noise),
    verdict(result, release),
  ])
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const slower = results.filter((result) => fails(timeOver(result)))
  const more = counted.filter((result) => fails(countOver(result)))
  const excess: Excess[] = [
    ...slower.map(({ preset, mode, release: one, base }) => ({
      preset,
      mode,
      upTo: Math.ceil(Math.max(...[one, base].flatMap(measured)) + 5),
    })),
    ...more.map(({ preset, mode, count, release: one, base }) => ({
      preset,
      mode,
      count,
      upTo: Math.max(one.here, one.second?.here ?? 0, base?.second?.here ?? 0),
    })),
  ]
  const over = [...slower.map(timeOver), ...more.map(countOver)]
  const earlierOnly = before && over.every((one) => !one.base)
  const worst = worstOf(results)
  return [
    '## Speed',
    '',
    `Processor time of \`--json\`, user and system, median of ${runs} runs. A row more than ${LIMIT}% above ` +
      `${before ? 'either of the two' : 'the release'} is measured again, and fails when it still is. ` +
      `One more than ${WARN}% above ${release} is measured again too, and warned about when it ` +
      `still is. "Noise" is ${release} against itself.`,
    '',
    ...(worst ? [`**Slower than ${release}**, which fails nothing: ${worst}.`, ''] : []),
    line(columns),
    line(columns.map(() => '---')),
    ...rows.map(line),
    ...countLines(counted, options),
    ...(notes.length > 0 ? ['', ...notes.map((note) => `- ${note}`)] : []),
    ...(excess.length > 0
      ? [
          '',
          'This build is slower, or does more, than what it is compared with.' +
            (earlierOnly
              ? ` Against the commit before nothing is over: what is above ${release} was merged ` +
                'earlier, and is not from this change.'
              : ''),
          `If that is meant to be, add these entries to the list in \`${ACCEPTED_FILE}\`, each ` +
            'with its reason, and keep the ones it has:',
          '',
          '```json',
          JSON.stringify(entriesFor(excess, release), null, 2),
          '```',
        ]
      : []),
    '',
  ].join('\n')
}

export async function check(
  options: CheckOptions,
  measurer: Measurer = ON_BUILDS
): Promise<{ failed: boolean; summary: string; warning?: string }> {
  const results: Result[] = []
  const counted: CountResult[] = []
  const notes: string[] = []
  const refused: string[] = []
  for (const preset of options.presets) {
    const judged = await judgePreset(preset, options, measurer)
    notes.push(...judged.notes)
    // The other projects are still measured, to name every entry that is needed at once.
    if (judged.refused) {
      refused.push(judged.refused)
      continue
    }
    results.push(...judged.results)
    counted.push(...(await compareCounts(preset, options, measurer)))
  }
  if (refused.length > 0) throw new Error(refused.join('\n'))
  const worst = worstOf(results)
  return {
    // For GitHub, which shows it on the run. It reads `%25` as a percent sign.
    ...(worst && {
      warning: `::warning title=Slower than ${options.release}::${worst.replaceAll('%', '%25')}`,
    }),
    failed:
      results.some((result) => fails(timeOver(result))) ||
      counted.some((result) => fails(countOver(result))),
    summary: summaryOf(results, counted, notes, options),
  }
}

const acceptedIn = (file: string) =>
  existsSync(file) ? parseAccepted(readFileSync(file, 'utf8')) : []

export async function main(args: string[], measurer: Measurer = ON_BUILDS): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      release: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      native: { type: 'boolean', default: false },
      runs: { type: 'string', default: '9' },
      quiet: { type: 'string', default: '1000' },
      preset: { type: 'string', multiple: true },
    },
  })
  if (!values.release || !values.head)
    throw new Error('give --release <cli.js> and --head <cli.js>')
  const [release, head] = [resolve(values.release), resolve(values.head)]
  const base = values.base === undefined ? undefined : resolve(values.base)
  // A cli.js lies in dist/, in the folder of its package.
  const rootOf = (cli: string) => dirname(dirname(cli))
  const { version } = JSON.parse(readFileSync(join(rootOf(release), 'package.json'), 'utf8'))
  const options: CheckOptions = {
    builds: { release, base, head },
    release: version,
    presets: values.preset ?? PRESETS,
    runs: Number(values.runs),
    accepted: acceptedIn(fileURLToPath(new URL('./accepted-slowdowns.json', import.meta.url))),
    acceptedBefore: base ? acceptedIn(join(rootOf(base), ACCEPTED_FILE)) : [],
    native: values.native,
    counts: { quietMs: Number(values.quiet) },
  }
  const { failed, summary, warning } = await check(options, measurer)
  console.log(summary)
  if (warning) console.log(warning)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  process.exitCode = failed ? 1 : 0
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch(notMeasured)
}

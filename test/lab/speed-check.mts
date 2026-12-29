/**
 * Fails when a build takes clearly more processor time for `--json` than the last release does, or
 * than `main` does without it. The builds take turns on one machine, against the lab's registry, so
 * that the computer they happen to run on doesn't matter.
 *
 *   node test/lab/speed-check.mts --release <cli.js> --head <cli.js> [--base <cli.js>]
 *                                 [--native] [--runs 9]
 *
 * Exit code 0: no slower. 1: slower. 2: it could not be measured, which includes a build that does
 * less than the others do.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { LabApp } from './app.mts'
import { isMain } from './main.mts'
import type { LoggedRequest } from './registry.mts'

/** Many declarations, a small workspace, and a release-age cooldown: where the work has grown before. */
export const PRESETS = ['huge', 'monorepo', 'release-age']

/** Percent. Two equal builds stay within a few, the median of a handful of runs apart. */
export const LIMIT = 10

const ACCEPTED_FILE = 'test/lab/accepted-slowdowns.json'
const MODES = ['first', 'repeated'] as const
type Mode = (typeof MODES)[number]
type Against = 'release' | 'base'

/** A slowdown that somebody wants, as `accepted-slowdowns.json` lists it. */
export interface Accepted {
  preset: string
  /** Both when left out. */
  mode?: Mode
  /** The percent it may be slower by, in place of the limit. */
  upTo: number
  /** The release it is compared with. Once another one is out, the entry counts no more. */
  release: string
  reason: string
}

const KEYS = ['preset', 'mode', 'upTo', 'release', 'reason']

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
    const { preset, mode, upTo, release, reason } = entry
    if (!PRESETS.includes(preset as string)) wrong(`"preset" is one of ${PRESETS.join(', ')}`)
    if (mode !== undefined && !MODES.includes(mode as Mode)) wrong('"mode" is first or repeated')
    if (typeof upTo !== 'number' || upTo <= LIMIT) wrong(`"upTo" is a number above ${LIMIT}`)
    if (typeof release !== 'string' || !release) wrong('"release" is the version compared with')
    if (typeof reason !== 'string' || !reason.trim()) wrong('"reason" says why it is worth it')
    return entry as unknown as Accepted
  })
}

interface Row {
  preset: string
  mode: Mode
}

export function limitFor(
  { preset, mode }: Row,
  against: Against,
  release: string,
  accepted: Accepted[],
  acceptedBefore: Accepted[]
): { limit: number; reason?: string } {
  // Not the reason: other words for it don't make it another slowdown.
  const same = (a: Accepted, b: Accepted) =>
    (['preset', 'mode', 'upTo', 'release'] as const).every((key) => a[key] === b[key])
  const found = accepted
    .filter((entry) => entry.release === release && entry.preset === preset)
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
}

/** `again` is the release a second time: what it differs by from itself is noise. */
type Label = 'release' | 'again' | 'base' | 'head'
type Times = Record<Mode, Partial<Record<Label, number[]>>>

async function measure(preset: string, options: CheckOptions): Promise<Times> {
  const { builds, runs, native } = options
  const all: [Label, string][] = [
    ['release', builds.release],
    ['again', builds.release],
    ...(builds.base ? [['base', builds.base] as [Label, string]] : []),
    ['head', builds.head],
  ]
  const times: Times = { first: {}, repeated: {} }
  /** What each asked the registry with nothing cached, in the run at hand. */
  const asked: Partial<Record<Label, Set<string>>> = {}
  const app = await LabApp.prepare({ preset, native })
  try {
    for (let run = 0; run < runs; run++) {
      // Who goes first changes, so that none always has the computer as another left it.
      for (const [label, cli] of run % 2 ? all.toReversed() : all) {
        app.fresh(cli)
        for (const mode of MODES) {
          const before = app.registry.requests.length
          const cpu = await processorTime(app, `${preset}, ${label}`, native)
          if (mode === 'first') asked[label] = askedOf(app.registry.requests.slice(before))
          times[mode][label] ??= []
          times[mode][label]?.push(cpu)
        }
      }
      mustAskAll(preset, asked)
    }
  } finally {
    await app.close()
  }
  return times
}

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

/** A build that asks less reads as faster, so it can't be measured against one that asks it all. */
function mustAskAll(preset: string, asked: Partial<Record<Label, Set<string>>>): void {
  const others = { release: 'the release', base: 'the commit before' } as const
  for (const [other, called] of Object.entries(others)) {
    const missed = [...(asked[other as Label] ?? [])].filter((name) => !asked.head?.has(name))
    if (missed.length === 0) continue
    const more = missed.length > 3 ? ` and ${missed.length - 3} more` : ''
    throw new Error(
      `${preset}: this build does not ask about ${missed.slice(0, 3).join(', ')}${more}, ` +
        `as ${called} does`
    )
  }
}

/** One `--json` run. A run that did less than all of it is not one to take the time of. */
async function processorTime(app: LabApp, what: string, native: boolean): Promise<number> {
  const run = await app.headless(['--json'])
  if (run.exitCode !== 0 || run.cpuMs === null) {
    throw new Error(`${what}: exit code ${run.exitCode}\n${run.stderr}`)
  }
  const { failed, auditFailed } = JSON.parse(run.stdout).summary
  if (failed > 0) throw new Error(`${what}: ${failed} lookups failed`)
  if (auditFailed > 0) throw new Error(`${what}: ${auditFailed} packages could not be audited`)
  if (native && !run.isNative) throw new Error(`${what}: ran without the native core`)
  return run.cpuMs
}

interface Comparison {
  percent: number
  limit: number
  reason?: string
  /** The percent of the second measurement, made when the first was over the limit. */
  second?: number
}

interface Result extends Row {
  ms: Partial<Record<Label, number>>
  noise: number
  release: Comparison
  base?: Comparison
}

const isOver = (comparison: Comparison) => comparison.percent > comparison.limit
const isSlower = (comparison: Comparison) =>
  isOver(comparison) && (comparison.second ?? Number.POSITIVE_INFINITY) > comparison.limit

async function measurePreset(preset: string, options: CheckOptions): Promise<Result[]> {
  const times = await measure(preset, options)
  const results = MODES.map((mode): Result => {
    const of = times[mode]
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
  const over = results.filter(({ release, base }) => isOver(release) || (base && isOver(base)))
  if (over.length === 0) return results
  const second = await measure(preset, options)
  for (const result of over) {
    const of = second[result.mode]
    result.release.second = difference(of.head as number[], of.release as number[])
    if (result.base) {
      result.base.second = difference(of.head as number[], of.base as number[])
    }
  }
  return results
}

const measured = (comparison?: Comparison) => [comparison?.percent ?? 0, comparison?.second ?? 0]

const percent = (value: number) => `${value > 0 ? '+' : ''}${value.toFixed(0)}%`

function cell(comparison: Comparison): string {
  const again =
    isOver(comparison) && comparison.second !== undefined
      ? `, again ${percent(comparison.second)}`
      : ''
  return `${percent(comparison.percent)}${again}`
}

function verdict({ release, base }: Result): string {
  const both = [release, ...(base ? [base] : [])]
  if (both.some(isSlower)) return '**slower**'
  const accepted = both.find((one) => one.percent > LIMIT && one.reason)
  return accepted ? `accepted: ${accepted.reason}` : 'ok'
}

function summaryOf(results: Result[], options: CheckOptions): string {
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
    cell(result.release),
    ...(result.base ? [cell(result.base)] : []),
    percent(result.noise),
    verdict(result),
  ])
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`
  const slower = results.filter((result) => verdict(result) === '**slower**')
  const example = slower.map(({ preset, mode, release: one, base }) => ({
    preset,
    mode,
    upTo: Math.ceil(Math.max(...[one, base].flatMap(measured)) + 5),
    release,
    reason: '',
  }))
  return [
    '## Speed',
    '',
    `Processor time of \`--json\`, user and system, median of ${runs} runs. A row more than ${LIMIT}% above ` +
      `${before ? 'either of the two' : 'the release'} is measured again, and fails when it still is. ` +
      `"Noise" is ${release} against itself.`,
    '',
    line(columns),
    line(columns.map(() => '---')),
    ...rows.map(line),
    ...(slower.length > 0
      ? [
          '',
          `This build is slower. If that is meant to be, say why in \`${ACCEPTED_FILE}\`:`,
          '',
          '```json',
          JSON.stringify(example, null, 2),
          '```',
        ]
      : []),
    '',
  ].join('\n')
}

export async function check(options: CheckOptions): Promise<{ failed: boolean; summary: string }> {
  const results: Result[] = []
  for (const preset of options.presets) results.push(...(await measurePreset(preset, options)))
  return {
    failed: results.some((result) => verdict(result) === '**slower**'),
    summary: summaryOf(results, options),
  }
}

const acceptedIn = (file: string) =>
  existsSync(file) ? parseAccepted(readFileSync(file, 'utf8')) : []

async function main(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      release: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      native: { type: 'boolean', default: false },
      runs: { type: 'string', default: '9' },
    },
  })
  if (!values.release || !values.head)
    throw new Error('give --release <cli.js> and --head <cli.js>')
  const [release, head] = [resolve(values.release), resolve(values.head)]
  const base = values.base === undefined ? undefined : resolve(values.base)
  // A cli.js lies in dist/, in the folder of its package.
  const rootOf = (cli: string) => dirname(dirname(cli))
  const { version } = JSON.parse(readFileSync(join(rootOf(release), 'package.json'), 'utf8'))
  const { failed, summary } = await check({
    builds: { release, base, head },
    release: version,
    presets: PRESETS,
    runs: Number(values.runs),
    accepted: acceptedIn(fileURLToPath(new URL('./accepted-slowdowns.json', import.meta.url))),
    acceptedBefore: base ? acceptedIn(join(rootOf(base), ACCEPTED_FILE)) : [],
    native: values.native,
  })
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  process.exitCode = failed ? 1 : 0
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
  })
}

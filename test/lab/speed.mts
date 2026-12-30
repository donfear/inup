/**
 * How long things take and how much work they are, in this build and in another. Each preset is set
 * up once, and the builds take turns on it, so that a busy moment hits both.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { BUILT_CLI, checkTwoBuilds, LabApp } from './app.mts'
import { METRIC_UNITS, type Metrics, median } from './metrics.mts'
import { browse, SPEED_RUNS } from './scenarios.mts'

/** The picker and the runs for scripts, each with nothing cached and then once more. */
const MODES = ['picker', '--json', '--check', '--agent']

export interface Sample {
  mode: string
  /** 0 is this build, 1 the other. */
  build: number
  metrics: Partial<Metrics>
}

export async function measure(app: LabApp, mode: string): Promise<Partial<Metrics>> {
  if (mode === 'picker') {
    app.start()
    const metrics = await browse(app)
    await app.terminal.close()
    return metrics
  }
  const run = await app.headless([mode], { count: true })
  // An older build has no --agent. That is a blank in the table, not the end of it.
  if (run.stderr.includes(`unknown option '${mode}'`)) return {}
  // 1 is `--check` saying that there is something to do.
  if (run.exitCode !== 0 && run.exitCode !== 1) throw new Error(`${mode}: ${run.stderr}`)
  return {
    loaded: Math.round(run.ms),
    cpu: run.cpuMs,
    memoryMb: run.memoryMb,
    work: run.instructions === null ? null : Math.round(run.instructions / 1e6),
  }
}

/** The medians, one line for each thing that was measured. */
export function table(samples: Sample[], builds: number): string {
  const lines: string[] = []
  for (const mode of new Set(samples.map((sample) => sample.mode))) {
    for (const [metric, unit] of Object.entries(METRIC_UNITS)) {
      const middle = Array.from({ length: builds }, (_, build) =>
        median(
          samples
            .filter((sample) => sample.mode === mode && sample.build === build)
            .map((sample) => sample.metrics[metric as keyof Metrics])
            .filter((value) => typeof value === 'number')
        )
      )
      if (middle.every((value) => value === null)) continue
      const [here, there] = middle
      const more = here !== null && there ? Math.round((here / there - 1) * 100) : null
      const shown = middle.map((value) => `${value ?? '-'} ${unit}`.padStart(12)).join(' |')
      const percent = more === null ? '' : `  ${more > 0 ? '+' : ''}${more}%`
      lines.push(`  ${mode.padEnd(15)}${metric.padEnd(14)}${shown}${percent}`)
    }
  }
  return lines.join('\n')
}

/** A build's file, with the version and the commit of the folder it lies in, where they are known. */
function nameOfBuild(cli: string): string {
  // A cli.js lies in dist/, in the folder of its package.
  const root = dirname(dirname(realpathSync(cli)))
  const known: string[] = []
  const manifest = join(root, 'package.json')
  if (existsSync(manifest)) {
    const { name, version } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (name === 'inup') known.push(version)
  }
  // Only a checkout of its own: one further up says nothing about a copy inside it.
  if (existsSync(join(root, '.git'))) {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    const changes = git('status', '--porcelain', '--untracked-files=no') ? ' with changes' : ''
    known.push(`checkout at ${git('rev-parse', '--short', 'HEAD')}${changes}`)
  }
  // From here, not in full: the output ends up in pull requests.
  const file = relative(process.cwd(), cli)
  return known.length > 0 ? `${file} (${known.join(', ')})` : file
}

export interface Comparison {
  /** The build of "this build". Left out, the one of this checkout. */
  cli?: string
  /** The build of "the other". Left out, nothing is compared. */
  against?: string
  runs: number
}

/** `presets` are names from SPEED_RUNS, all of them when there are none. */
export async function speed(
  presets: string[],
  { cli = BUILT_CLI, against, runs }: Comparison,
  take = measure
) {
  const builds = [resolve(cli), ...(against ? [resolve(against)] : [])]
  const all = Object.keys(SPEED_RUNS)
  const unknown = presets.find((name) => !all.includes(name))
  if (unknown) throw new Error(`no speed run "${unknown}": use ${all.join(', ')}`)
  if (builds.length > 1) checkTwoBuilds(builds[0], builds[1])
  for (const [index, build] of builds.entries()) {
    console.log(`${index === 0 ? 'this build:' : 'the other: '} ${nameOfBuild(build)}`)
  }
  for (const name of presets.length > 0 ? presets : all) {
    const app = await LabApp.prepare(SPEED_RUNS[name as keyof typeof SPEED_RUNS])
    const samples: Sample[] = []
    try {
      for (let run = 0; run < runs; run++) {
        // Who goes first changes, so that neither always has the computer as the other left it.
        const order = [...builds.keys()]
        if (run % 2) order.reverse()
        for (const mode of MODES) {
          for (const build of order) {
            app.fresh(builds[build])
            samples.push({ mode, build, metrics: await take(app, mode) })
            samples.push({ mode: `${mode} again`, build, metrics: await take(app, mode) })
          }
        }
      }
    } finally {
      await app.close()
    }
    const columns = builds.length > 1 ? '  this build | the other' : ''
    console.log(`\n${name} (median of ${runs})${columns}\n${table(samples, builds.length)}`)
  }
}

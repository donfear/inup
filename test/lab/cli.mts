import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { closeAll, type LaunchOptions } from './app.mts'
import type { Finding } from './checks.mts'
import { parseKeys, playSession, RESIZE, randomSession, type Session, shrink } from './fuzz.mts'
import { Catch, checkIssues, compareBuilds, describeFailure, tryUpgrade } from './hunt.mts'
import { type Issue, IssueStore } from './issues.mts'
import { KNOWN, type Known, knownFailure } from './known.mts'
import { METRIC_UNITS, type Metrics, median } from './metrics.mts'
import { PRESETS } from './presets.mts'
import { NETWORKS, type Network } from './registry.mts'
import { type Result, SCENARIOS, type Scenario, SPEED_RUNS, speedRun } from './scenarios.mts'
import { ask, open, type Reply, SERVES, serve } from './session.mts'
import { noTerminal } from './terminal.mts'
import { randomUpgrade, runUpgrade, traitsOf, type UpgradeCase } from './upgrades.mts'
import { watch } from './watch.mts'

const HELP = `Runs the built CLI in a real terminal, against a made-up project and registry.
Build first: pnpm build

  pnpm lab [scenario...]        run the scenarios (all of them by default); exits 1 on findings
  pnpm lab list                 scenarios, presets and networks
  pnpm lab fuzz                 press random keys and check every frame
      --seeds <n>               how many sessions (8)      --from <seed>   the first seed (1)
      --steps <n>               keys per session (60)
  pnpm lab replay <keys>        press the given keys, checking every frame
  pnpm lab upgrades             upgrade random repositories and compare every file (--seeds, --from);
                                exits 1 on what test/lab/known.mts does not list
  pnpm lab upgrade <issue>      run the repository that was saved with an issue
  pnpm lab speed                time the picker            --runs <n>      per preset (5)
      --against <cli.js>        and compare with another build, taking turns

  pnpm lab next                 what to do now, for an agent that works by itself
  pnpm lab hunt                 all of the above with new seeds, and an issue for every new bug
      --seeds <n>               how many upgrades (300)
  pnpm lab issues               what is open, by theme         --all    what is done too
  pnpm lab issues <id>          one of them, in full
  pnpm lab issues check [id...] see which are still there; marks the others as fixed
  pnpm lab issues add <title>   one that was found some other way
  pnpm lab issues take <id...> --by <name>      start fixing them
  pnpm lab issues review <id...> --pr <url>     they are fixed there
  pnpm lab issues ask <id> <question>           a person has to decide something first
  pnpm lab issues answer <id> <answer>
  pnpm lab issues reject <id> <why>
  pnpm lab evidence <id...>     before and after, as Markdown with pictures for a pull request
      --against <cli.js>        the build from before    --theme <name>   a folder for it
      --publish                 push the pictures to the lab-media branch, so that GitHub shows them

  pnpm lab open                 open a picker that stays open, then drive it
      --early                   don't wait until everything has loaded
      --session <name>          needed on all of these when more than one is open
  pnpm lab press <keys>         press keys, and check the screen after each
  pnpm lab type <text>          type text
  pnpm lab send <keys>          press keys, but don't wait for the network
  pnpm lab wait <regex>         wait for text to show up
  pnpm lab screen               what is on the screen
  pnpm lab shot <file.png>      a picture of it, with colors (.svg works everywhere)
  pnpm lab info                 timings, requests, changed files
  pnpm lab close

  pnpm lab watch                see all of the above happen: run it in a second window
      --pace <ms>               and wait this long before every key, so that you can follow

For open and replay:
  --preset <name>               which project (mixed)      --size <CxR>    window size (120x40)
  --network <name>              how the registry answers (instant)
  --dirty                       a git repository with changes (only for open)
Everywhere: --cli <cli.js>      test another build         -- <flags>      flags for inup itself
Keys: characters and up down left right home end pageup pagedown enter tab space esc backspace
ctrl-c, separated by spaces or commas. 80x24 resizes the window.`

const REPORT = join(fileURLToPath(new URL('../..', import.meta.url)), 'tmp', 'lab')

/** Like parseArgs, but a wrong flag ends in one line. */
const parse: typeof parseArgs = (config) => {
  try {
    return parseArgs(config)
  } catch (error) {
    console.error(`${(error as Error).message.split('. ')[0]}: see pnpm lab --help`)
    process.exit(2)
  }
}

const { values: flags, positionals } = parse({
  args: process.argv.slice(2).filter((_, index, all) => !passedOn(all).includes(index)),
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    cli: { type: 'string' },
    preset: { type: 'string', default: 'mixed' },
    size: { type: 'string', default: '120x40' },
    network: { type: 'string', default: 'instant' },
    dirty: { type: 'boolean', default: false },
    early: { type: 'boolean', default: false },
    seeds: { type: 'string' },
    from: { type: 'string', default: '1' },
    all: { type: 'boolean', default: false },
    by: { type: 'string' },
    pr: { type: 'string' },
    theme: { type: 'string' },
    publish: { type: 'boolean', default: false },
    session: { type: 'string', default: 'main' },
    steps: { type: 'string', default: '60' },
    runs: { type: 'string', default: '5' },
    against: { type: 'string' },
    jobs: { type: 'string', default: '4' },
    pace: { type: 'string', default: '0' },
  },
})

/** Positions of `--` and everything behind it: flags for inup. */
function passedOn(args: string[]): number[] {
  const at = args.indexOf('--')
  return at === -1 ? [] : args.map((_, index) => index).filter((index) => index >= at)
}

const cli = flags.cli && resolve(flags.cli)

/** A flag that counts something. Without the check a typo would run nothing and look fine. */
function count(name: 'seeds' | 'from' | 'steps' | 'runs' | 'jobs', otherwise = ''): number {
  const value = flags[name] ?? otherwise
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error(`--${name} takes a whole number from 1 up, not "${value}"`)
  }
  return Number(value)
}

/** Set by Ctrl+C. What still goes wrong after it is no news. */
let stopped = false

function launchOptions(): LaunchOptions {
  const size = RESIZE.exec(flags.size)
  if (!size) throw new Error(`--size takes columns and rows, such as 80x24, not "${flags.size}"`)
  if (!NETWORKS.includes(flags.network as Network)) {
    throw new Error(`unknown network "${flags.network}": use ${NETWORKS.join(', ')}`)
  }
  const args = process.argv.slice(2)
  return {
    preset: flags.preset,
    network: flags.network as Network,
    columns: Number(size[1]),
    rows: Number(size[2]),
    dirty: flags.dirty,
    args: args.includes('--') ? args.slice(args.indexOf('--') + 1) : [],
    cli,
  }
}

/** Runs `work` on every item, `jobs` at a time, and keeps the order of the results. */
async function inParallel<T, R>(items: T[], jobs: number, work: (item: T) => Promise<R>) {
  const results: R[] = []
  const queue = [...items.entries()]
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift())
      results[next[0]] = await work(next[1])
  }
  await Promise.all(Array.from({ length: jobs }, worker))
  return results
}

/** Without the time limits in CI: there they say more about the machine. They are still printed. */
const failing = (findings: Finding[]) =>
  findings.filter(({ check }) => check !== 'too-slow' || !process.env.CI)

function print(name: string, { findings }: Result): void {
  if (stopped) return
  console.log(`${failing(findings).length > 0 ? '✗' : '✓'} ${name}`)
  for (const { check, detail } of findings.slice(0, 5)) {
    console.log(`    ${check}: ${detail.split('\n')[0]}`)
  }
  if (findings.length > 5) console.log(`    … and ${findings.length - 5} more`)
}

interface Played {
  name: string
  findings: Finding[]
  /** The command that shows it again. */
  again: string
}

function clearReports(): void {
  for (const file of existsSync(REPORT) ? readdirSync(REPORT) : []) {
    // Pictures and other things somebody put there stay.
    if (file.endsWith('.md')) rmSync(join(REPORT, file))
  }
}

/** Everything about a failure, for whoever fixes it. Written at once: the rest may never end. */
function save({ name, findings, again }: Played): void {
  if (stopped || failing(findings).length === 0) return
  mkdirSync(REPORT, { recursive: true })
  const body = findings.map((one) => `## ${one.check}\n\n${one.detail}\n\n${one.screen ?? ''}\n`)
  writeFileSync(join(REPORT, `${name}.md`), `# ${name}\n\nAgain: ${again}\n\n${body.join('\n')}`)
}

/** The last line, and the exit code. */
function report(results: Played[]): number {
  const failed = results.filter(({ findings }) => failing(findings).length > 0)
  if (failed.length === 0) return 0
  console.log(`\n${failed.length} of ${results.length} failed. Screens: tmp/lab/`)
  return 1
}

async function runScenarios(names: string[]): Promise<Played[]> {
  const unknown = names.find((name) => !SCENARIOS.some((scenario) => scenario.name === name))
  if (unknown) throw new Error(`unknown scenario "${unknown}": see pnpm lab list`)
  const chosen = SCENARIOS.filter(({ name }) => names.length === 0 || names.includes(name))
  const run = async ({ name, run: play }: Scenario) => {
    const result = await play(cli)
    print(name, result)
    const played = { name, findings: result.findings, again: `pnpm lab ${name}` }
    save(played)
    return played
  }
  const alone = await inParallel(
    chosen.filter((one) => one.alone),
    1,
    run
  )
  const together = await inParallel(
    chosen.filter((one) => !one.alone),
    count('jobs'),
    run
  )
  return [...alone, ...together]
}

function replayCommand({ preset, columns, rows, keys, launch }: Session): string {
  const network =
    launch?.network && launch.network !== 'instant' ? ` --network ${launch.network}` : ''
  const args = launch?.args?.length ? ` -- ${launch.args.join(' ')}` : ''
  return `pnpm lab replay --preset ${preset} --size ${columns}x${rows}${network} '${keys.join(' ')}'${args}`
}

const seedsFrom = (first: number, count: number) =>
  Array.from({ length: count }, (_, index) => first + index)

async function playSeeds(seeds: number[]): Promise<Played[]> {
  const steps = count('steps')
  return inParallel(seeds, count('jobs'), async (seed) => {
    const session = randomSession(seed, steps)
    const played = await playSession(session, cli)
    const name = `fuzz-${seed}`
    print(`${name} (${session.preset}, ${played.keys.length} keys)`, played)
    const { findings } = played
    const long = { ...session, keys: played.keys }
    const found = { name, findings, again: replayCommand(long) }
    if (findings.length === 0) return found
    save(found)
    // Every try at one that hangs would take minutes.
    if (findings.every(({ check }) => check !== 'stuck')) {
      found.again = replayCommand(await shrink(long, findings[0], cli))
      save(found)
    }
    if (!stopped) console.log(`    seed ${seed} again: ${found.again}`)
    return found
  })
}

async function upgrades(): Promise<number> {
  const seeds = seedsFrom(count('from'), count('seeds', '200'))
  const seen = new Map<Known, number>()
  let failed = 0
  await inParallel(seeds, count('jobs'), async (seed) => {
    for (const failure of await tryUpgrade(seed, cli)) {
      const { found, traits } = failure
      const known = knownFailure(found.check, traits)
      if (known) seen.set(known, (seen.get(known) ?? 0) + 1)
      else {
        failed++
        if (!stopped)
          console.log(`✗ seed ${seed}: ${describeFailure(failure)}\n    ${found.detail}`)
      }
    }
  })
  // The others may still be there: a few seeds don't have every kind of repository. So more of the
  // right kind are tried.
  const missing = KNOWN.filter((known) => !seen.has(known))
  await inParallel(missing, count('jobs'), async (known) => {
    const kind = seedsFrom(count('from') + seeds.length, 3000).filter((seed) => {
      const traits = traitsOf(randomUpgrade(seed))
      return known.traits.every((trait) => traits.includes(trait))
    })
    for (const seed of kind.slice(0, 100)) {
      const findings = await runUpgrade(randomUpgrade(seed), cli)
      if (findings.some(({ check }) => check === known.check)) return
    }
    seen.set(known, 0)
  })
  for (const [known, times] of seen) {
    const what = `${known.check} with ${known.traits.join(', ')}: ${known.why}`
    if (times > 0) console.log(`known, ${times} times: ${what}`)
    else console.log(`gone, delete it from test/lab/known.mts: ${what}`)
  }
  console.log(`${seeds.length} upgrades, ${failed} went wrong in a way that is not known`)
  return failed > 0 ? 1 : 0
}

async function upgrade(id: string): Promise<number> {
  const findings = await runUpgrade(IssueStore.open().dataOf(Number(id)) as UpgradeCase, cli)
  for (const { check, detail } of findings) console.log(`✗ ${check}: ${detail}`)
  if (findings.length === 0) console.log('✓ everything is as it has to be')
  return findings.length > 0 ? 1 : 0
}

/** Everything the lab can do, with seeds nobody has tried. New bugs become issues. */
async function hunt(): Promise<number> {
  clearReports()
  const store = IssueStore.open()
  const repositories = count('seeds', '300')
  const first = store.takeSeeds(repositories)
  const caught = new Catch(store)

  console.log(`Upgrading ${repositories} repositories, from seed ${first}`)
  await inParallel(seedsFrom(first, repositories), count('jobs'), async (seed) => {
    const failures = await tryUpgrade(seed, cli, (...what) => caught.explains(...what))
    for (const failure of failures) caught.addUpgrade(failure)
  })
  console.log('Using the picker')
  const played = [...(await playSeeds(seedsFrom(first, 8))), ...(await runScenarios([]))]
  for (const { name, findings, again } of played) {
    if (findings.length > 0) caught.addPicker(name, findings[0], again)
  }
  const { added, known } = caught
  console.log(`\n${added.size} new, ${known.size} known ones seen again\n\n${store.list()}`)
  return 0
}

function issues([what, ...rest]: string[]): number {
  const store = IssueStore.open()
  const id = Number(rest[0])
  const words = rest.slice(1).join(' ')
  const needs = (value: string | undefined, name: string) => {
    if (!value) throw new Error(`${name} is missing: see pnpm lab --help`)
    return value
  }
  const tell = (moved: Issue) => console.log(`${moved.id}  ${moved.stage}: ${moved.title}`)
  switch (what) {
    case undefined:
      console.log(store.list(flags.all))
      return 0
    case 'check':
      return checkIssues(store, rest.map(Number), cli)
    case 'add': {
      const title = needs(rest.join(' '), 'the title')
      const evidence = '_Describe it here, with the output._'
      const found = { check: 'by-hand', traits: [title], title, evidence, again: '' }
      console.log(store.record(found).issue.path)
      return 0
    }
    case 'take':
      for (const one of rest) tell(store.take(Number(one), needs(flags.by, '--by <name>')))
      return 0
    case 'review':
      for (const one of rest) tell(store.review(Number(one), needs(flags.pr, '--pr <url>')))
      return 0
    case 'ask':
      tell(store.ask(id, needs(words, 'the question')))
      return 0
    case 'answer':
      tell(store.answer(id, needs(words, 'the answer')))
      return 0
    case 'reject':
      tell(store.reject(id, needs(words, 'the reason')))
      return 0
    default:
      if (!/^\d+$/.test(what)) throw new Error(`unknown "issues ${what}": see pnpm lab --help`)
      console.log(readFileSync(store.get(Number(what)).path, 'utf8'))
      return 0
  }
}

async function evidence(ids: string[]): Promise<number> {
  if (!flags.against) throw new Error('--against <cli.js> has to name the build from before')
  const theme = flags.theme ?? ids.join('-')
  const options = { cli, folder: join(REPORT, 'evidence', theme), share: flags.publish }
  const store = IssueStore.open()
  console.log(await compareBuilds(store, ids.map(Number), resolve(flags.against), options))
  return 0
}

async function replay(keys: string[]): Promise<number> {
  const { preset, columns = 120, rows = 40, network, args, dirty } = launchOptions()
  if (dirty) throw new Error('--dirty asks a question first: use pnpm lab open')
  const session = {
    preset,
    columns,
    rows,
    keys: parseKeys(keys.join(' ')),
    launch: { network, args },
  }
  clearReports()
  const result = await playSession(session, cli)
  print('replay', result)
  if (result.leftOut.length > 0) {
    console.log(
      `    left out, they would leave the list: ${result.leftOut.join(' ')}. Use pnpm lab open`
    )
  }
  const played = { name: 'replay', findings: result.findings, again: replayCommand(session) }
  save(played)
  return report([played])
}

/** Takes turns between the builds, so that a busy moment hits both. */
async function speed(): Promise<number> {
  const builds = flags.against ? [cli, resolve(flags.against)] : [cli]
  const runs = count('runs')
  for (const [name, options] of Object.entries(SPEED_RUNS)) {
    const samples = builds.map((): Metrics[] => [])
    for (let run = 0; run < runs; run++) {
      for (const [index, build] of builds.entries()) {
        const { metrics, findings } = await speedRun(options)(build)
        if (!metrics) throw new Error(findings[0]?.detail ?? 'no measurements')
        samples[index].push(metrics)
      }
    }
    console.log(`\n${name} (median of ${runs})${flags.against ? '  this build | the other' : ''}`)
    for (const [metric, unit] of Object.entries(METRIC_UNITS)) {
      const middle = samples.map((measured) =>
        median(measured.map((one) => one[metric as keyof Metrics]).filter((one) => one !== null))
      )
      const spread = samples[0].map((one) => one[metric as keyof Metrics] ?? 0)
      const range = `${Math.min(...spread)}-${Math.max(...spread)}`
      const shown = middle.map((one) => `${one ?? '-'} ${unit}`.padStart(12)).join(' |')
      console.log(`  ${metric.padEnd(14)}${shown}   (${range})`)
    }
  }
  return 0
}

function list(): void {
  console.log('Scenarios')
  for (const { name, about } of SCENARIOS) console.log(`  ${name.padEnd(20)}${about}`)
  console.log('\nPresets')
  for (const [name, { about }] of Object.entries(PRESETS))
    console.log(`  ${name.padEnd(20)}${about}`)
  console.log(`  ${'random:<seed>'.padEnd(20)}a made-up project, the same every time`)
  console.log(`\nNetworks: ${NETWORKS.join(', ')}`)
}

function tell({ text, ok }: Reply): number {
  console.log(text)
  return ok ? 0 : 1
}

/** They ask no picker to start, so they work without a pseudo-terminal too. */
const WITHOUT_TERMINAL = [
  ...['list', 'issues', 'next', 'watch'],
  ...['press', 'send', 'type', 'wait', 'screen', 'shot', 'info', 'close'],
]

async function main(): Promise<number> {
  const [command, ...rest] = positionals
  if (flags.help) {
    console.log(HELP)
    return 0
  }
  const why = WITHOUT_TERMINAL.includes(command) ? '' : noTerminal()
  if (why) throw new Error(why)
  switch (command) {
    case 'list':
      list()
      return 0
    case 'fuzz':
      clearReports()
      return report(await playSeeds(seedsFrom(count('from'), count('seeds', '8'))))
    case 'upgrades':
      return upgrades()
    case 'upgrade':
      return upgrade(rest[0])
    case 'hunt':
      return hunt()
    case 'issues':
      return issues(rest)
    case 'evidence':
      return evidence(rest)
    case 'next':
      console.log(IssueStore.open().next())
      return 0
    case 'replay':
      return replay(rest)
    case 'speed':
      return speed()
    case 'watch':
      await watch(Number(flags.pace))
      return -1
    case 'open':
      if (process.env[SERVES]) {
        await serve(launchOptions(), flags.session, flags.early)
        return -1
      }
      launchOptions()
      return tell(await open(flags.session))
    case 'press':
    case 'send':
    case 'type':
    case 'wait':
    case 'screen':
    case 'shot':
    case 'info':
    case 'close':
      return tell(await ask(flags.session, command, rest))
    default:
      clearReports()
      return report(await runScenarios(positionals))
  }
}

// The viewer gives its own terminal back.
if (positionals[0] !== 'watch') {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (stopped) return
      stopped = true
      void closeAll().finally(() => process.exit(130))
    })
  }
}

main().then(
  (code) => {
    if (code >= 0 && !stopped) process.exit(code)
  },
  (error: Error) => {
    if (stopped) return
    console.error(error.message)
    process.exit(2)
  }
)

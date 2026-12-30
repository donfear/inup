import { LabApp, type LaunchOptions } from './app.mts'
import {
  type Change,
  checkAnnounced,
  checkConfirmation,
  checkExit,
  checkFrame,
  checkLoading,
  checkOutside,
  checkProtocol,
  checkQuestionShown,
  checkRedraw,
  checkRows,
  type Finding,
  frameOf,
  readWholeList,
  rowFor,
} from './checks.mts'
import { type Metrics, measure } from './metrics.mts'
import { PickerModel } from './model.mts'
import { type Choice, type PickerRow, standsFor } from './picker.mts'
import { buildPreset } from './presets.mts'
import { within } from './terminal.mts'

export interface Result {
  findings: Finding[]
  metrics?: Metrics
}

export interface Scenario {
  name: string
  /** What a user does, and what has to come out of it. */
  about: string
  /** Measures speed, so nothing else may run at the same time. */
  alone?: boolean
  run: (cli?: string) => Promise<Result>
}

/** Collects findings while a scenario plays, each once and with the screen it was seen on. */
export class Watch {
  readonly findings: Finding[] = []
  readonly keys: number[] = []
  model: PickerModel | null = null
  private readonly app: LabApp

  constructor(app: LabApp) {
    this.app = app
  }

  add(findings: Finding[], context = ''): void {
    for (const { check, detail } of findings) {
      const text = context ? `${detail} (${context})` : detail
      if (!this.findings.some((known) => known.check === check && known.detail === text)) {
        const screen = this.app.started ? this.app.terminal.lines().join('\n') : undefined
        this.findings.push({ check, detail: text, screen })
      }
    }
  }

  expect(holds: boolean, check: string, detail: string): void {
    if (!holds) this.add([{ check, detail }])
  }

  /** Presses keys one by one. After each, the frame, a redraw of it and the model have to agree. */
  async press(...keys: string[]): Promise<void> {
    const { terminal } = this.app
    for (const key of keys) {
      const [before, drawn] = [this.app.picker().view, terminal.paints.length]
      const reaction = await terminal.press(key)
      if (reaction !== null) this.keys.push(reaction)
      this.model?.press(key)
      // Opening and closing a box may start from an empty screen. In the list it would flicker.
      const inList = before === 'list' && this.app.picker().view === 'list'
      const erased = terminal.paints.slice(drawn).some((paint) => paint.clears > 0)
      this.expect(!inList || !erased, 'flicker', `${key} erased the whole screen`)
      await this.look(`after ${key}`)
    }
  }

  /**
   * Presses keys in one write. The screen and the model have to agree after them, and together they
   * may cost no more than three updates of the screen and 60 kB.
   */
  async together(...keys: string[]): Promise<void> {
    const { updates, bytes } = await this.app.terminal.pressTogether(keys)
    for (const key of keys) this.model?.press(key)
    const what = `${keys.length} keys at once`
    this.expect(updates <= 3, 'too-much-work', `${what} took ${updates} updates, the limit is 3`)
    const kilobytes = Math.round(bytes / 1000)
    this.expect(bytes <= 60_000, 'too-much-work', `${what} sent ${kilobytes} kB, the limit is 60`)
    await this.look(`after ${what}`)
  }

  /** Moves down to a package, or fails when the list doesn't have it. */
  async goTo(name: string): Promise<void> {
    for (let moves = this.app.picker().total ?? 0; moves >= 0; moves--) {
      if (this.app.picker().rows.find((row) => row.focused)?.name === name) return
      await this.app.terminal.press('down')
      this.model?.press('down')
    }
    throw new Error(`${name} is not in the list`)
  }

  async look(context: string): Promise<void> {
    const { terminal } = this.app
    await this.app.settle()
    if (terminal.exit) {
      const { exitCode, signal } = terminal.exit
      const last = terminal.transcript().split('\n').slice(-5).join('\n')
      throw new Error(`inup ended by itself ${context}, with ${signal ?? exitCode}:\n${last}`)
    }
    this.add(checkFrame(frameOf(terminal)), context)
    if (this.model) this.add(this.model.compare(this.app.picker()), context)
    this.add(await checkRedraw(terminal), context)
  }

  /** Reads the whole list, checks it against the preset and starts the model on it. */
  async readList(): Promise<void> {
    const rows = await readWholeList(this.app)
    const [listed, held] = [true, false].map((offered) =>
      this.app.project.rows.filter((row) => offered === ((row.range ?? row.latest) !== null))
    )
    this.add(checkRows(rows, listed))
    // Searches go by the whole name, so the model needs it where the list has to cut it.
    for (const row of rows) {
      const whole = this.app.project.rows.find((one) => row.cut && standsFor(row.name, one.name))
      if (whole) row.name = whole.name
    }
    const page = () => Math.max(1, this.app.terminal.rows - 7)
    this.model = new PickerModel(rows, page, held.map(rowFor))
    await this.look('at rest')
  }

  async quit(exitCode = 0): Promise<Metrics> {
    const exit = await this.app.quit()
    this.add(checkExit(this.app.terminal, exitCode))
    this.add(checkProtocol(this.app.terminal))
    return measure(this.app.terminal.paints, this.keys, this.app.blocks(), exit)
  }
}

/**
 * Runs `steps` on a fresh app and always cleans up. An exception is a finding, not a crash, and so
 * is a picker that isn't done in time.
 */
export async function play(
  options: LaunchOptions,
  steps: (app: LabApp, watch: Watch) => Promise<Metrics | undefined>,
  start = true
): Promise<Result> {
  const app = await (start ? LabApp.launch(options) : LabApp.prepare(options))
  const watch = new Watch(app)
  try {
    const metrics = await within(options.limitMs ?? 120_000, steps(app, watch))
    return { findings: watch.findings, metrics }
  } catch (error) {
    watch.add([
      {
        check: app.running ? 'stuck' : 'died',
        detail: error instanceof Error ? error.message : String(error),
      },
    ])
    return { findings: watch.findings }
  } finally {
    watch.add(checkOutside(app))
    await app.close()
  }
}

/** Plays a scenario in several ways, one after the other, until one hangs: the next ones would too. */
async function each<T>(
  ways: readonly T[],
  name: (way: T) => string,
  run: (way: T) => Promise<Result>
): Promise<Result> {
  const findings: Finding[] = []
  for (const way of ways) {
    const result = await run(way)
    findings.push(
      ...result.findings.map((one) => ({ ...one, detail: `${name(way)}: ${one.detail}` }))
    )
    if (result.findings.some(({ check }) => check === 'stuck')) break
  }
  return { findings }
}

/** Plays a scenario in several ways side by side, where one waits for the network most of the time. */
async function atOnce<T>(
  ways: readonly T[],
  name: (way: T) => string,
  run: (way: T) => Promise<Result>
): Promise<Result> {
  const results = await Promise.all(ways.map((way) => each([way], name, run)))
  return { findings: results.flatMap(({ findings }) => findings) }
}

/** Opens, loads, reads everything, quits. The backbone of the loading scenarios. */
const loads = (options: LaunchOptions) => (cli?: string) =>
  play({ ...options, cli }, async (app, watch) => {
    await app.loaded()
    watch.add(checkLoading(app.terminal.paints))
    await watch.readList()
    return watch.quit()
  })

/**
 * Upper limits. Times are about five times what a laptop needs, but a busy machine can still miss
 * them; updates and bytes hardly depend on the machine. They catch something becoming slow, not
 * something becoming slower: `pnpm lab speed --against` compares two builds.
 */
function checkBudget(metrics: Metrics, budget: Partial<Metrics>): Finding[] {
  return Object.entries(budget).flatMap(([name, limit]) => {
    const value = metrics[name as keyof Metrics]
    if (value !== null && value <= (limit ?? 0)) return []
    const check = ['updates', 'kilobytes'].includes(name) ? 'too-much-work' : 'too-slow'
    return [{ check, detail: `${name} is ${value}, the limit is ${limit}` }]
  })
}

const timed = (preset: string): LaunchOptions => ({ preset, network: 'home' })

/** What `pnpm lab speed` times. */
export const SPEED_RUNS = {
  single: timed('single'),
  monorepo: timed('monorepo'),
  huge: timed('huge'),
  history: timed('history'),
  pnpm11: timed('pnpm11'),
  'release-age': timed('release-age'),
  folders: timed('folders'),
  star: timed('star'),
  patch: timed('patch'),
}

/** Waits for the list, moves around in it and searches, as fast as someone types, and quits. */
export async function browse(app: LabApp, watch = new Watch(app)): Promise<Metrics> {
  await app.loaded()
  const keys = 'j j j j j j j j j j pagedown pagedown end home m u / c o r e esc'
  for (const key of keys.split(' ')) {
    const reaction = await app.terminal.press(key)
    if (reaction !== null) watch.keys.push(reaction)
  }
  return watch.quit()
}

export const speedRun =
  (options: LaunchOptions, budget: Partial<Metrics> = {}) =>
  (cli?: string) =>
    play({ ...options, cli }, async (app, watch) => {
      const metrics = await browse(app, watch)
      watch.add(checkBudget(metrics, budget))
      return metrics
    })

const SIZES: [number, number][] = [
  [200, 60],
  [120, 40],
  [100, 30],
  [80, 24],
  [60, 20],
  [50, 15],
  [40, 12],
]

export const SCENARIOS: Scenario[] = [
  {
    name: 'speed-monorepo',
    about: '180 packages on a normal connection: opens, fills and reacts fast enough',
    alone: true,
    run: speedRun(SPEED_RUNS.monorepo, {
      opened: 1500,
      firstRow: 2500,
      loaded: 6000,
      longestPause: 1500,
      updates: 90,
      kilobytes: 100,
      keyMedian: 50,
      keyWorst: 250,
      longestBlock: 500,
      memoryMb: 400,
    }),
  },
  {
    name: 'speed-huge',
    about: '1200 packages on a normal connection: opens, fills and reacts fast enough',
    alone: true,
    run: speedRun(SPEED_RUNS.huge, {
      opened: 1500,
      firstRow: 5000,
      loaded: 25_000,
      longestPause: 2500,
      updates: 600,
      kilobytes: 350,
      keyMedian: 50,
      keyWorst: 300,
      longestBlock: 1500,
      memoryMb: 700,
    }),
  },
  {
    name: 'load-mixed',
    about: 'every kind of dependency is listed once, in order, with the right versions',
    run: loads({ preset: 'mixed', network: 'home', columns: 160 }),
  },
  {
    name: 'load-monorepo',
    about: 'a pnpm workspace with catalogs, on a normal connection',
    run: loads({ preset: 'monorepo', network: 'home', columns: 160 }),
  },
  {
    name: 'load-huge',
    about: '1200 packages in 121 projects',
    run: loads({ preset: 'huge', network: 'home', columns: 160 }),
  },
  {
    name: 'load-reverse',
    about: 'the registry answers the end of the list first',
    run: loads({ preset: 'single', network: 'reverse', columns: 160 }),
  },
  {
    name: 'load-stragglers',
    about: 'three packages take 3 s, the others must not wait for them',
    run: (cli) =>
      play({ preset: 'single', network: 'stragglers', columns: 160, cli }, async (app, watch) => {
        const others = app.project.rows.length - 3
        await app.terminal.waitFor(() => (app.picker().total ?? 0) >= others, 'the fast packages')
        const waiting = app.registry.pending() > 0
        watch.expect(waiting, 'held-back', 'they were only listed once the slow ones had arrived')
        await app.loaded()
        watch.add(checkLoading(app.terminal.paints))
        await watch.readList()
        return watch.quit()
      }),
  },
  {
    name: 'load-flaky',
    about: 'a quarter of the lookups fail once and are tried again',
    run: loads({ preset: 'single', network: 'flaky', columns: 160 }),
  },
  {
    name: 'second-run',
    about: 'started again: the same list, now from the cache',
    run: (cli) =>
      play({ preset: 'mixed', network: 'home', columns: 160, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        await app.quit()
        const answered = app.registry.requests.length
        app.start()
        await app.loaded()
        watch.add(checkLoading(app.terminal.paints))
        await watch.readList()
        const fresh = app.registry.requests.slice(answered).filter((one) => one.method === 'GET')
        const again = fresh.filter((one) => one.status === 200 && !one.path.startsWith('/__host/'))
        watch.expect(again.length === 0, 'not-cached', `${again.length} packages downloaded again`)
        return watch.quit()
      }),
  },
  {
    name: 'load-down',
    about: 'no connection: says so instead of "up to date"',
    run: (cli) =>
      play({ preset: 'mixed', network: 'down', cli }, async (app, watch) => {
        await app.terminal.ended()
        const text = app.terminal.transcript()
        watch.expect(/could not be checked/.test(text), 'silent-failure', `it said: ${text}`)
        watch.expect(!/Everything is up to date/.test(text), 'silent-failure', `it said: ${text}`)
        return watch.quit()
      }),
  },
  {
    name: 'up-to-date',
    about: 'nothing to upgrade: ends by itself and says so',
    run: (cli) =>
      play({ preset: 'current', network: 'home', cli }, async (app, watch) => {
        await app.terminal.ended()
        const text = app.terminal.transcript()
        watch.expect(/up to date/.test(text), 'wrong-message', `it said: ${text}`)
        return watch.quit()
      }),
  },
  {
    name: 'keys',
    about: 'move, select, search and filter: every key does what the key table says',
    run: (cli) =>
      play({ preset: 'mixed', columns: 160, rows: 20, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        const keys = [
          'down down up space right right left end down up pageup pagedown pagedown g G k j',
          'm l u d space d p o p o v v u enter / @ a c m e / down space enter down esc',
          '/ z z z backspace backspace esc u',
        ]
        await watch.press(...keys.join(' ').split(' '))
        return watch.quit()
      }),
  },
  {
    name: 'held-key',
    about: 'keys that arrive together are drawn once, and every one of them counts',
    run: (cli) =>
      play({ preset: 'monorepo', columns: 120, rows: 40, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        await watch.press('home')
        await watch.together(...Array<string>(60).fill('down'))
        await watch.together('space', 'down', 'space', 'down', 'right', 'up', 'left')
        await watch.together(...Array<string>(300).fill('down'))
        await watch.together('/', ...'core', 'down', 'space', 'enter', 'down')
        await watch.together('?', 'down', 'down', '?', 'pageup', 'space')
        return watch.quit()
      }),
  },
  {
    name: 'boxes',
    about: 'the details, theme, help and performance boxes open, scroll and close cleanly',
    run: (cli) =>
      play({ preset: 'mixed', columns: 110, rows: 30, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        await watch.press('?', 'down', 'down', 'up', '?', '!', 'down', '!')
        await watch.press('t', 'down', 'down', 'esc', 't', 'down', 'enter', 'down', 'up')
        await watch.goTo('both-targets')
        await watch.press('i')
        await watch.press('down', 'down', 'up', 'right', 'left', 'tab', 'tab', 'esc', 'down')
        return watch.quit()
      }),
  },
  {
    name: 'sizes',
    about: 'list and boxes at every size from 200x60 to 40x12',
    run: (cli) =>
      each(
        SIZES,
        (size) => size.join('x'),
        ([columns, rows]) =>
          play({ preset: 'mixed', columns, rows, cli }, async (app, watch) => {
            await app.loaded()
            await watch.look('the list')
            for (const box of ['i', '?', '!', 't']) {
              await app.terminal.press(box)
              await watch.look(`in the ${box} box`)
              await app.terminal.press('down')
              await watch.look(`in the ${box} box, scrolled`)
              await app.terminal.press('esc')
              await watch.look(`after the ${box} box`)
            }
            return watch.quit()
          })
      ),
  },
  {
    name: 'resize',
    about: 'the window is resized while running, in the list and in a box',
    run: (cli) =>
      play({ preset: 'mixed', columns: 200, rows: 60, cli }, async (app, watch) => {
        await app.loaded()
        for (const box of ['', 'i', '?']) {
          if (box) await app.terminal.press(box)
          for (const [columns, rows] of [...SIZES, ...SIZES.toReversed()]) {
            await app.terminal.resize(columns, rows)
            await watch.look(`resized to ${columns}x${rows}${box && ` with the ${box} box open`}`)
          }
          if (box) await app.terminal.press('esc')
          await app.terminal.press('end')
        }
        return watch.quit()
      }),
  },
  {
    name: 'hostile',
    about: 'text from the registry can not escape its place; failed lookups are counted',
    run: (cli) =>
      play({ preset: 'hostile', columns: 100, rows: 30, cli }, async (app, watch) => {
        await app.loaded()
        watch.expect(
          /3 unavailable/.test(app.picker().status),
          'silent-failure',
          `three lookups failed, the status says "${app.picker().status}"`
        )
        await watch.readList()
        for (const _ of app.picker().rows) {
          await watch.press('i')
          for (const key of ['down', 'down', 'right', 'left']) await watch.press(key)
          await watch.press('i', 'down')
        }
        const sent = app.terminal.raw
        watch.expect(!sent.includes('\x1b]'), 'escape-injection', 'an OSC sequence got out')
        watch.expect(
          !sent.includes('\u202e'),
          'escape-injection',
          'a text direction override got out'
        )
        return watch.quit()
      }),
  },
  {
    name: 'cooldown',
    about: 'versions that are too young are held back, marked, counted, and shown by c',
    run: (cli) =>
      play({ preset: 'cooldown', columns: 160, cli }, async (app, watch) => {
        await app.loaded()
        const all = app.project.rows
        const listed = all.filter((row) => row.range !== null || row.latest !== null)
        const check = async (expected: typeof all, context: string) => {
          const rows = await readWholeList(app)
          watch.add(checkRows(rows, expected), context)
          await watch.look(context)
          const hidden = all.length - expected.length
          const counted = /(\d+) fully held/.exec(app.terminal.lines()[0])?.[1] ?? 0
          watch.expect(
            Number(counted) === hidden,
            'held-count',
            `${counted}, not ${hidden}, ${context}`
          )
        }
        await check(listed, 'at rest')
        await app.terminal.press('c')
        await check(all, 'with the held ones')
        await app.terminal.press('l')
        const { selected } = app.picker()
        watch.expect(selected === listed.length, 'wrong-result', `${selected} selected with l`)
        await app.terminal.press('c')
        await check(listed, 'without them again')
        return watch.quit()
      }),
  },
  {
    name: 'keys-while-loading',
    about: 'the cursor stays on its package while rows arrive around it',
    run: (cli) =>
      play({ preset: 'monorepo', network: 'slow', columns: 160, cli }, async (app, watch) => {
        await app.terminal.waitFor(() => app.picker().rows.length > 4, 'the first rows')
        await app.terminal.press('down')
        const focused = () => app.picker().rows.find((row) => row.focused)
        const mine = focused()
        const stays = () => {
          const now = focused()
          watch.expect(
            now?.name === mine?.name && now?.current === mine?.current,
            'cursor-moved',
            `the cursor went from ${mine?.name} to ${now?.name} by itself`
          )
          return !app.picker().loading
        }
        await app.terminal.waitFor(stays, 'the list to finish loading', 60_000)
        await app.loaded()
        watch.add(checkLoading(app.terminal.paints))
        await watch.readList()
        return undefined
      }),
  },
  {
    name: 'keys-in-a-big-tree',
    about: 'the picker reacts while it loads a project with a patch and 20,000 folders',
    alone: true,
    run: (cli) => {
      const { files, packages, rows } = buildPreset('monorepo')
      // Most of a repository can be build output, and a pinned patch makes inup find out where
      // each project with that package is installed.
      const [{ name }] = rows
      const version = packages.find((pkg) => pkg.name === name)!.releases[0].version
      const patches = `patchedDependencies:\n  "${name}@${version}": patches/one.patch\n`
      const output = Array.from({ length: 20_000 }, (_, i) => [`target/${i % 100}/${i}/out`, ''])
      const more = {
        // `**`: the members can be anywhere.
        'pnpm-workspace.yaml': files['pnpm-workspace.yaml'].replace('packages/*', '"**"') + patches,
        ...Object.fromEntries(output),
      }
      return play({ preset: 'monorepo', network: 'slow', files: more, cli }, async (app, watch) => {
        await app.loaded()
        const metrics = await watch.quit()
        watch.add(checkBudget(metrics, { longestBlock: 250 }))
        return metrics
      })
    },
  },
  {
    name: 'pick-and-install',
    about: 'pick, confirm, install: exactly the picked versions are written, and nothing else',
    run: (cli) =>
      play({ preset: 'monorepo', columns: 160, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        await watch.press('m', '/', 'c', 'o', 'r', 'e', 'enter', 'l', 'esc', 'down', 'space')
        const picked = watch.model?.selection() ?? []
        await app.terminal.press('enter')
        await app.terminal.waitFor(() => app.picker().view === 'confirm', 'the confirmation')
        await app.terminal.press('y')
        await app.terminal.ended()
        const changes = writes(app, picked)
        const expected = { ...app.project.files }
        for (const { file, type, name, from, to } of changes) {
          expected[file] = replaceVersion(expected[file], type, name, from, to)
        }
        for (const [file, text] of Object.entries(expected)) {
          watch.expect(
            app.read(file) === text,
            'wrong-write',
            firstDifference(file, app.read(file), text)
          )
        }
        const installs = app.installs()
        watch.expect(
          installs.length === 1 && installs[0].command.startsWith('pnpm install'),
          'install',
          `ran ${JSON.stringify(installs)}, expected one pnpm install`
        )
        watch.add(checkAnnounced(app.terminal.transcript(), changes, true))
        return watch.quit()
      }),
  },
  {
    name: 'confirmation',
    about: 'Enter asks about exactly the selected rows, whatever is picked and however wide it is',
    run: (cli) =>
      play({ preset: 'huge', columns: 160, rows: 30, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        for (const [how, columns] of [
          ['m', 60],
          ['l', 100],
          ['by hand', 160],
        ] as const) {
          if (how === 'by hand') await pickApart(app, watch)
          else await watch.press(how)
          const changes = writes(app, watch.model?.selection() ?? [])
          await app.terminal.resize(columns, 30)
          watch.add(await confirmation(app, changes), `${how}, in ${columns} columns`)
          await app.terminal.press('n')
          await app.terminal.waitFor(() => app.picker().view === 'list', 'the list')
          await app.terminal.resize(160, 30)
          await app.terminal.press('home')
          watch.model?.press('home')
          await watch.press('u')
        }
        return watch.quit()
      }),
  },
  {
    name: 'confirm-while-loading',
    about: 'Enter before the last package is there: says how many are missing, and N gets them',
    run: (cli) =>
      each(
        ['at once', 'once everything has loaded'],
        (when) => `N ${when}`,
        (when) =>
          play(
            { preset: 'single', network: 'stragglers', columns: 160, cli },
            async (app, watch) => {
              const { rows, packages } = app.project
              const listed = () => app.picker().total ?? 0
              await app.terminal.waitFor(() => listed() >= rows.length - 3, 'the fast packages')
              await app.terminal.press('m')
              // This package.json declares everything once, so a missing row is a missing package.
              const missing = rows.length - listed()
              // A window that the list fits, and the list with what is said about the rest does not.
              await app.terminal.resize(160, app.picker().selected + 5)
              await app.terminal.press('enter')
              await app.terminal.waitFor(() => app.picker().view === 'confirm', 'the confirmation')
              watch.add(checkQuestionShown(app.terminal.lines()))
              const right = `Not included: ${missing} of ${packages.length} packages`
              const said = /Not included.*/.exec(app.terminal.transcript())?.[0]
              watch.expect(
                missing > 0 && said?.startsWith(right) === true,
                'wrong-confirmation',
                `says "${said}", expected "${right}"`
              )
              if (when !== 'at once') await app.settle()
              await app.terminal.press('n')
              await app.terminal.resize(160, 40)
              await app.loaded()
              await watch.readList()
              expectChoices(watch, ofM)
              const changes = writes(app, watch.model?.selection() ?? [])
              watch.add(await confirmation(app, changes), 'after N')
              const text = app.terminal.lines().join('\n')
              watch.expect(!/Not included/.test(text), 'wrong-confirmation', 'something is missing')
              await app.terminal.press('esc')
              return watch.quit()
            }
          )
      ),
  },
  {
    name: 'select-while-loading',
    about: 'm and l also go for the packages that are still to come, until u',
    run: (cli) =>
      atOnce(
        [
          { keys: 'm u', choice: () => null },
          // Each goes for the rows that its filter shows.
          {
            keys: 'l d m d',
            choice: (row) => (!row.badges.includes('D') && ofM(row)) || ofL(row),
          },
        ] satisfies { keys: string; choice: Choose }[],
        ({ keys }) => keys,
        ({ keys, choice }) =>
          play({ preset: 'single', network: 'slow', columns: 160, cli }, async (app, watch) => {
            await app.terminal.waitFor(() => app.picker().rows.length > 4, 'the first rows')
            for (const key of keys.split(' ')) await app.terminal.press(key)
            // What a person does to a row stays, whatever was pressed before.
            const focused = () => app.picker().rows.find((row) => row.focused)
            const before = focused()
            await app.terminal.press('space')
            const mine = before && { ...before, chosen: toggled(before) }
            const [is, meant] = [focused()?.chosen, mine?.chosen]
            watch.expect(is === meant, 'wrong-result', `space left ${is}, expected ${meant}`)
            const { total, loading } = app.picker()
            watch.expect(loading !== null, 'too-late', `all ${total} rows were there by then`)
            await app.loaded()
            await watch.readList()
            expectChoices(watch, choice, mine)
            return watch.quit()
          })
      ),
  },
  {
    name: 'back-from-confirm',
    about: 'N on the confirmation returns to the list with the selection as it was',
    run: (cli) =>
      play({ preset: 'mixed', columns: 160, cli }, async (app, watch) => {
        await app.loaded()
        await watch.readList()
        await watch.press('m', 'down', 'space')
        await app.terminal.press('enter')
        await app.terminal.press('n')
        await app.terminal.waitFor(() => app.picker().view === 'list', 'the list')
        await app.terminal.press('home')
        watch.model?.press('home')
        await watch.look('back in the list')
        watch.expect(app.changedFiles().length === 0, 'wrong-write', 'files changed before Y')
        return watch.quit()
      }),
  },
  {
    name: 'leaving',
    about: 'q, Ctrl+C and Esc on the confirmation change nothing and give the terminal back',
    run: (cli) =>
      each(
        [
          ['q', ['q'], 0],
          ['Ctrl+C', ['ctrl-c'], 130],
          ['Ctrl+C in a box', ['i', 'ctrl-c'], 130],
          ['Ctrl+C while searching', ['/', 'ctrl-c'], 130],
          ['Esc on the confirmation', ['m', 'enter', 'esc'], 0],
          ['Ctrl+C on the confirmation', ['m', 'enter', 'ctrl-c'], 130],
        ] as const,
        ([name]) => name,
        ([, keys, exitCode]) =>
          play({ preset: 'mixed', cli }, async (app, watch) => {
            await app.loaded()
            for (const key of keys) await app.terminal.press(key)
            await app.terminal.ended()
            watch.expect(app.changedFiles().length === 0, 'wrong-write', 'files were changed')
            watch.expect(app.installs().length === 0, 'install', 'an install was run')
            return watch.quit(exitCode)
          })
      ),
  },
  {
    name: 'dirty-tree',
    about: 'asks before starting over local changes, and takes no for an answer',
    run: async (cli) => {
      const no = await play({ preset: 'mixed', dirty: true, cli }, async (app, watch) => {
        await app.terminal.waitFor(() => app.picker().view === 'prompt', 'the question')
        await app.terminal.press('n')
        return watch.quit()
      })
      const yes = await play(
        { preset: 'mixed', dirty: true, columns: 160, cli },
        async (app, watch) => {
          await app.terminal.waitFor(() => app.picker().view === 'prompt', 'the question')
          await app.terminal.press('y')
          await app.loaded()
          await watch.readList()
          return watch.quit()
        }
      )
      return { findings: [...no.findings, ...yes.findings] }
    },
  },
  {
    name: 'same-as-json',
    about: 'the picker and --json report the same updates',
    run: (cli) =>
      play(
        { preset: 'monorepo', cli },
        async (app, watch) => {
          const { stdout, stderr, exitCode } = await app.headless(['--json'])
          watch.expect(exitCode === 0, 'exit', `--json ended with ${exitCode}: ${stderr}`)
          const report = JSON.parse(stdout) as { outdated: Record<string, string | undefined>[] }
          // One entry per declaration there, one row per different declaration here.
          const key = (...parts: unknown[]) => parts.join(' ')
          const reported = new Set(
            report.outdated.map((entry) =>
              key(entry.name, entry.current, entry.type, entry.catalog ?? '')
            )
          )
          const expected = new Set(
            app.project.rows.map((row) => key(row.name, row.spec, row.type, row.catalog ?? ''))
          )
          for (const one of expected)
            watch.expect(reported.has(one), 'lost-row', `${one} not in --json`)
          for (const one of reported)
            watch.expect(expected.has(one), 'unexpected-row', `${one} in --json`)
          return undefined
        },
        false
      ),
  },
  {
    name: 'same-report',
    about: 'the same project gives the same report, whatever answers first, in any language',
    run: async (cli) => {
      const starts: Pick<LaunchOptions, 'network' | 'diskOrder' | 'env'>[] = [
        { diskOrder: 1 },
        { diskOrder: 2, network: 'reverse', env: { LC_ALL: 'et_EE.UTF-8' } },
        { diskOrder: 3, network: 'home', env: { LC_ALL: 'cs_CZ.UTF-8' } },
      ]
      const findings: Finding[] = []
      const reports = new Map<string, string>()
      for (const start of starts) {
        const app = await LabApp.prepare({ preset: 'monorepo', cli, ...start })
        try {
          for (const flag of ['--json', '--agent', '--check']) {
            const { stdout, stderr } = await app.headless([flag])
            // Every start has a folder and a registry of its own.
            const said = `${stdout}${stderr}`
              .replaceAll(app.directory, '<project>')
              .replaceAll(app.registry.origin, '<registry>')
            const first = reports.get(flag) ?? said
            reports.set(flag, first)
            if (said !== first) {
              const detail = firstDifference(flag, said, first)
              findings.push({ check: 'another-report', detail })
            }
          }
        } finally {
          await app.close()
        }
      }
      return { findings }
    },
  },
]

/** Every version that has to be written for what is selected. */
function writes(app: LabApp, picked: ReturnType<PickerModel['selection']>): Change[] {
  return picked.flatMap(({ row, column }) => {
    const match = app.project.rows.find(
      (one) =>
        one.name === row.name &&
        standsFor(row.current, one.spec) &&
        (one.catalog !== undefined) === row.badges.includes('C') &&
        typeBadge(one.type) === typeBadgeOf(row.badges)
    )
    // A row that is not in the preset is a finding of `checkRows`.
    const { files = [], name = '', spec = '', catalog } = match ?? {}
    const type = catalog === undefined ? (match?.type ?? 'dependencies') : 'catalog'
    return files.map((file) => ({
      ...{ file, type, catalog, name, from: spec, to: match?.[column] ?? '' },
    }))
  })
}

/** Presses Enter, and compares the question with what it has to be about. */
async function confirmation(app: LabApp, changes: Change[]): Promise<Finding[]> {
  await app.terminal.press('enter')
  await app.terminal.waitFor(() => app.picker().view === 'confirm', 'the confirmation')
  return [
    ...checkConfirmation(app.terminal.transcript(), changes),
    ...checkQuestionShown(app.terminal.lines()),
  ]
}

/** Gives the rows of one package something different each, for the first packages with several. */
async function pickApart(app: LabApp, watch: Watch): Promise<void> {
  const rows = watch.model?.visible() ?? []
  const byName = [...Map.groupBy(rows, ({ name }) => name)]
  const press = async (key: string) => {
    await app.terminal.press(key)
    watch.model?.press(key)
  }
  for (const [name] of byName.sort(([, a], [, b]) => b.length - a.length).slice(0, 4)) {
    for (const key of ['/', ...name, 'enter']) await press(key)
    for (const [index] of (watch.model?.visible() ?? []).entries()) {
      for (let times = 0; times <= index % 2; times++) await press('right')
      await press('down')
    }
    await watch.look(`after picking ${name}`)
    await press('esc')
  }
}

/** What `space` makes of a row. */
const toggled = (row: PickerRow): Choice => {
  if (row.chosen !== 'current') return 'current'
  return row.range ? 'range' : row.latest ? 'latest' : 'current'
}

type Choose = (row: PickerRow) => Choice | null
const ofM: Choose = (row) => (row.range ? 'range' : null)
const ofL: Choose = (row) => (row.latest ? 'latest' : ofM(row))

/**
 * What `m` and `l` have to leave selected at rest. They never pick a peer, nor touch `mine`, the row
 * that was changed by hand.
 */
function expectChoices(watch: Watch, choice: Choose, mine?: PickerRow): void {
  for (const row of watch.model?.visible() ?? []) {
    const byHand = row.name === mine?.name && row.current === mine.current
    const right = byHand ? mine.chosen : (!row.badges.includes('P') && choice(row)) || 'current'
    const detail = `${row.name} ${row.current} is at ${row.chosen}, expected ${right}`
    watch.expect(row.chosen === right, 'wrong-result', detail)
  }
}

const typeBadge = (type: string) =>
  ({ devDependencies: 'D', peerDependencies: 'P', optionalDependencies: 'O' })[type] ?? ''
const typeBadgeOf = (badges: string[]) => ['D', 'P', 'O'].find((one) => badges.includes(one)) ?? ''

/** The text with one version changed and every other byte as it was. */
export function replaceVersion(
  text: string,
  section: string,
  name: string,
  from: string,
  to: string
): string {
  const start = Math.max(0, text.indexOf(`"${section}"`))
  const quoted = text.indexOf(`"${name}": "${from}"`, start)
  const line = quoted === -1 ? `"${name}": ${from}\n` : `"${name}": "${from}"`
  const at = quoted === -1 ? text.indexOf(line) : quoted
  return text.slice(0, at) + line.replace(from, to) + text.slice(at + line.length)
}

function firstDifference(file: string, is: string, expected: string): string {
  const [left, right] = [is.split('\n'), expected.split('\n')]
  const index = right.findIndex((line, i) => line !== left[i])
  return `${file}, line ${index + 1}: "${left[index]?.trim()}", expected "${right[index]?.trim()}"`
}

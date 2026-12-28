import { LabApp, type LaunchOptions } from './app.mts'
import {
  checkExit,
  checkFrame,
  checkLoading,
  checkProtocol,
  checkRedraw,
  checkRows,
  type Finding,
  frameOf,
  readWholeList,
} from './checks.mts'
import { type Metrics, measure } from './metrics.mts'
import { PickerModel } from './model.mts'
import { standsFor } from './picker.mts'
import { sleep } from './terminal.mts'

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
    for (const key of keys) {
      const reaction = await this.app.terminal.press(key)
      if (reaction !== null) this.keys.push(reaction)
      this.model?.press(key)
      await this.look(`after ${key}`)
    }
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
    this.add(checkRows(rows, this.app.project.rows))
    // Searches go by the whole name, so the model needs it where the list has to cut it.
    for (const row of rows) {
      const whole = this.app.project.rows.find((one) => row.cut && standsFor(row.name, one.name))
      if (whole) row.name = whole.name
    }
    this.model = new PickerModel(rows, () => Math.max(1, this.app.terminal.rows - 7))
    await this.look('at rest')
  }

  async quit(exitCode = 0): Promise<Metrics> {
    const exit = await this.app.quit()
    this.add(checkExit(this.app.terminal, exitCode))
    this.add(checkProtocol(this.app.terminal))
    return measure(this.app.terminal.paints, this.keys, this.app.blocks(), exit)
  }
}

/** Runs `play` on a fresh app and always cleans up. An exception is a finding, not a crash. */
export async function play(
  options: LaunchOptions,
  steps: (app: LabApp, watch: Watch) => Promise<Metrics | undefined>,
  start = true
): Promise<Result> {
  const app = await (start ? LabApp.launch(options) : LabApp.prepare(options))
  const watch = new Watch(app)
  try {
    const metrics = await steps(app, watch)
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
    await app.close()
  }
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
 * Upper limits, about five times what a laptop needs, so that they hold on a busy CI machine too.
 * They catch something becoming slow, not something becoming slower: `pnpm lab speed --against`
 * compares two builds.
 */
function checkBudget(metrics: Metrics, budget: Partial<Metrics>): Finding[] {
  return Object.entries(budget).flatMap(([name, limit]) => {
    const value = metrics[name as keyof Metrics]
    if (value !== null && value <= (limit ?? 0)) return []
    return [{ check: 'too-slow', detail: `${name} is ${value}, the limit is ${limit}` }]
  })
}

export const SPEED_RUNS: Record<string, LaunchOptions> = {
  single: { preset: 'single', network: 'home' },
  monorepo: { preset: 'monorepo', network: 'home' },
  huge: { preset: 'huge', network: 'home' },
}

/** Loads a preset, moves around in the list and searches, as fast as someone types. */
export const speedRun =
  (options: LaunchOptions, budget: Partial<Metrics> = {}) =>
  (cli?: string) =>
    play({ ...options, cli }, async (app, watch) => {
      await app.loaded()
      const keys = [
        ...'jjjjjjjjjj',
        'pagedown',
        'pagedown',
        'end',
        'home',
        'm',
        'u',
        '/',
        ...'core',
        'esc',
      ]
      for (const key of keys) {
        const reaction = await app.terminal.press(key)
        if (reaction !== null) watch.keys.push(reaction)
      }
      const metrics = await watch.quit()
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
        await app.loaded()
        watch.add(checkLoading(app.terminal.paints))
        await watch.readList()
        const metrics = await watch.quit()
        watch.expect(
          metrics.firstRow !== null && metrics.firstRow < 3000,
          'held-back',
          `the first row came after ${metrics.firstRow} ms, with only three slow packages`
        )
        return metrics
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
        await app.terminal.exited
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
        await app.terminal.exited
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
        await watch.press('down', 'down', 'up', 'space', 'right', 'right', 'left', 'end', 'down')
        await watch.press('up', 'pageup', 'pagedown', 'pagedown', 'g', 'G', 'k', 'j')
        await watch.press(
          'm',
          'l',
          'u',
          'd',
          'space',
          'd',
          'p',
          'o',
          'p',
          'o',
          'v',
          'v',
          'u',
          'enter'
        )
        await watch.press(
          '/',
          '@',
          'a',
          'c',
          'm',
          'e',
          '/',
          'down',
          'space',
          'enter',
          'down',
          'esc'
        )
        await watch.press('/', 'z', 'z', 'z', 'backspace', 'backspace', 'esc', 'u')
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
        while (app.picker().rows.find((row) => row.focused)?.name !== 'both-targets') {
          await app.terminal.press('down')
          watch.model?.press('down')
        }
        await watch.press('i')
        await watch.press('down', 'down', 'up', 'right', 'left', 'tab', 'tab', 'esc', 'down')
        return watch.quit()
      }),
  },
  {
    name: 'sizes',
    about: 'list and boxes at every size from 200x60 to 40x12',
    run: async (cli) => {
      const findings: Finding[] = []
      for (const [columns, rows] of SIZES) {
        const result = await play({ preset: 'mixed', columns, rows, cli }, async (app, watch) => {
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
        findings.push(
          ...result.findings.map((one) => ({ ...one, detail: `${columns}x${rows}: ${one.detail}` }))
        )
      }
      return { findings }
    },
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
          for (const row of rows) {
            const held = expected.some((one) => one.name === row.name && one.held)
            const marked = row.badges.includes('HELD')
            watch.expect(marked === held, 'held-badge', `${row.name}, ${context}: ${marked}`)
          }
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
        while (app.picker().loading) {
          const now = focused()
          watch.expect(
            now?.name === mine?.name && now?.current === mine?.current,
            'cursor-moved',
            `the cursor went from ${mine?.name} to ${now?.name} by itself`
          )
          await sleep(25)
        }
        await app.loaded()
        watch.add(checkLoading(app.terminal.paints))
        await watch.readList()
        return undefined
      }),
  },
  {
    name: 'upgrade',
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
        await app.terminal.exited
        const expected = { ...app.project.files }
        for (const { row, to } of picked) {
          const match = app.project.rows.find(
            (one) =>
              one.name === row.name &&
              one.spec === row.current &&
              (one.catalog !== undefined) === row.badges.includes('C') &&
              typeBadge(one.type) === typeBadgeOf(row.badges)
          )
          for (const file of match?.files ?? []) {
            expected[file] = replaceVersion(
              expected[file],
              match?.type ?? '',
              row.name,
              row.current,
              to
            )
          }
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
        return watch.quit()
      }),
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
    run: async (cli) => {
      const ways: [string, string[], number][] = [
        ['q', ['q'], 0],
        ['Ctrl+C', ['ctrl-c'], 130],
        ['Ctrl+C in a box', ['i', 'ctrl-c'], 130],
        ['Ctrl+C while searching', ['/', 'ctrl-c'], 130],
        ['Esc on the confirmation', ['m', 'enter', 'esc'], 0],
        ['Ctrl+C on the confirmation', ['m', 'enter', 'ctrl-c'], 130],
      ]
      const findings: Finding[] = []
      for (const [name, keys, exitCode] of ways) {
        const result = await play({ preset: 'mixed', cli }, async (app, watch) => {
          await app.loaded()
          for (const key of keys) await app.terminal.press(key)
          await app.terminal.exited
          watch.expect(app.changedFiles().length === 0, 'wrong-write', 'files were changed')
          watch.expect(app.installs().length === 0, 'install', 'an install was run')
          return watch.quit(exitCode)
        })
        findings.push(
          ...result.findings.map((one) => ({ ...one, detail: `${name}: ${one.detail}` }))
        )
      }
      return { findings }
    },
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
]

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

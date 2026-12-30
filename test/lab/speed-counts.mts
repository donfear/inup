/**
 * Counts what a run waits for however little processor time it takes: requests to the advisory
 * endpoint, those among them that wait for the answer to an earlier one, and what a picker does
 * before its first lookup. Counts and not milliseconds, so that a slow machine changes none of them.
 */
import { type HeadlessResult, LabApp } from './app.mts'

export const COUNTS = ['requests', 'in-a-row', 'screen-first', 'check-first'] as const
export type Count = (typeof COUNTS)[number]
export const HEADLESS_RUNS = ['first', 'repeated'] as const
export const PICKER_RUNS = ['picker first', 'picker repeated'] as const
export type CountedRun = (typeof HEADLESS_RUNS)[number] | (typeof PICKER_RUNS)[number]

/** One count of one run, for each build. Less is better. */
export interface Counted<Label extends string> {
  mode: CountedRun
  count: Count
  of: Partial<Record<Label, number>>
}

export interface CountOptions {
  /** Every build has to run with the native core. */
  native: boolean
  /** An advisory answer is held until nothing else has been asked for this long. */
  quietMs: number
  /** How long a picker may take to show its list. */
  waitMs?: number
}

/** One `--json` run. A run that did less than all of it is not one to measure. */
export async function report(app: LabApp, what: string, native: boolean): Promise<HeadlessResult> {
  const run = await app.headless(['--json'])
  if (run.exitCode !== 0 || run.cpuMs === null) {
    throw new Error(`${what}: exit code ${run.exitCode}\n${run.stderr}`)
  }
  const { failed, auditFailed } = JSON.parse(run.stdout).summary
  if (failed > 0) throw new Error(`${what}: ${failed} lookups failed`)
  if (auditFailed > 0) throw new Error(`${what}: ${auditFailed} packages could not be audited`)
  if (native && !run.isNative) throw new Error(`${what}: ran without the native core`)
  return run
}

/** The advisory requests of one run, and how many of them went out one after the other. */
async function advisories(app: LabApp, run: () => Promise<unknown>) {
  const before = app.registry.advisoryRounds.length
  await run()
  const rounds = app.registry.advisoryRounds.slice(before)
  const inARow = rounds.length === 0 ? 0 : Math.max(...rounds) - Math.min(...rounds) + 1
  return { requests: rounds.length, 'in-a-row': inARow }
}

/** Starts the picker, waits for its list, quits, and returns what it began in which order. */
async function startPicker(app: LabApp, what: string, waitMs?: number): Promise<string[]> {
  app.start()
  await app.loaded(waitMs)
  await app.quit()
  const order = app.startOrder()
  const missing = ['lookup', 'screen', 'check'].find((step) => !order.includes(step))
  if (missing) throw new Error(`${what}: the picker started without a ${missing} that the lab saw`)
  return order
}

export async function countPreset<Label extends string>(
  preset: string,
  builds: [Label, string][],
  { native, quietMs, waitMs }: CountOptions
): Promise<Counted<Label>[]> {
  const rows = new Map<string, Counted<Label>>()
  const note = (mode: CountedRun, label: Label, counts: Partial<Record<Count, number>>) => {
    for (const count of COUNTS) {
      const value = counts[count]
      if (value === undefined) continue
      const row: Counted<Label> = rows.get(`${mode} ${count}`) ?? { mode, count, of: {} }
      row.of[label] = value
      rows.set(`${mode} ${count}`, row)
    }
  }
  const app = await LabApp.prepare({ preset, native })
  app.registry.holdAdvisories(quietMs)
  try {
    for (const [label, cli] of builds) {
      const what = `${preset}, ${label}`
      app.fresh(cli)
      for (const mode of HEADLESS_RUNS) {
        note(mode, label, await advisories(app, () => report(app, what, native)))
      }
      app.fresh(cli)
      for (const mode of PICKER_RUNS) {
        let order: string[] = []
        const counts = await advisories(app, async () => {
          order = await startPicker(app, what, waitMs)
        })
        const beforeLookup = (step: string) => Number(order.indexOf(step) < order.indexOf('lookup'))
        note(mode, label, {
          ...counts,
          'screen-first': beforeLookup('screen'),
          'check-first': beforeLookup('check'),
        })
      }
    }
  } finally {
    await app.close()
  }
  return [...rows.values()]
}

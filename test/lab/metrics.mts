import type { Block } from './app.mts'
import { readPicker } from './picker.mts'
import type { ExitReport, Paint } from './terminal.mts'

/** What a user notices about speed. Times are milliseconds since launch. */
export interface Metrics {
  /** The picker is on the screen, still empty. */
  opened: number | null
  firstRow: number | null
  /** Every package is listed. */
  loaded: number | null
  /** Longest time nothing moved between opening and loaded. */
  longestPause: number | null
  /** Screen updates between opening and loaded, and what they sent. */
  updates: number
  kilobytes: number
  /** Updates that moved a visible row down, away from where someone was looking. */
  jumps: number
  /** From a key press to the first change on the screen. */
  keyMedian: number | null
  keyWorst: number | null
  /** Longest time the program could not react at all, after the picker opened. */
  longestBlock: number | null
  cpu: number | null
  memoryMb: number | null
  /** Instructions the processor ran, in millions: the same on a busy computer. See work.mts. */
  work: number | null
}

export const METRIC_UNITS: Record<keyof Metrics, string> = {
  opened: 'ms',
  firstRow: 'ms',
  loaded: 'ms',
  longestPause: 'ms',
  updates: '',
  kilobytes: 'kB',
  jumps: '',
  keyMedian: 'ms',
  keyWorst: 'ms',
  longestBlock: 'ms',
  cpu: 'ms',
  memoryMb: 'MB',
  work: 'M',
}

export function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted.length === 0 ? null : sorted[Math.floor(sorted.length / 2)]
}

export function measure(
  paints: Paint[],
  keys: number[] = [],
  blocks: Block[] = [],
  exit: ExitReport | null = null
): Metrics {
  const frames = paints.map((paint) => ({
    ...paint,
    picker: readPicker(paint.lines, paint.alternate),
  }))
  const open = frames.findIndex((frame) => frame.picker.view === 'list')
  const lists = open === -1 ? [] : frames.slice(open)
  // Some versions show the first packages before they say that they load more.
  const lastLoading = lists.findLastIndex(({ picker }) => picker.loading !== null)
  const done = lists.findIndex(
    ({ picker }, index) => index > lastLoading && picker.view === 'list' && (picker.total ?? 0) > 0
  )
  const loading = done === -1 ? lists : lists.slice(0, done + 1)

  let jumps = 0
  let longestPause: number | null = null
  for (const [index, frame] of loading.entries()) {
    const before = loading[index - 1]
    if (!before) continue
    longestPause = Math.max(longestPause ?? 0, frame.at - before.at)
    const places = new Map(before.picker.rows.map((row) => [row.name, row.y]))
    if (frame.picker.rows.some((row) => row.y > (places.get(row.name) ?? row.y))) jumps++
  }

  const opened = lists[0]?.at ?? null
  const felt = opened === null ? [] : blocks.filter((block) => block.at + block.ms > opened)
  const round = (value: number | null | undefined) =>
    value === null || value === undefined ? null : Math.round(value * 10) / 10
  return {
    opened: round(opened),
    firstRow: round(lists.find(({ picker }) => picker.rows.length > 0)?.at),
    loaded: round(done === -1 ? null : lists[done].at),
    longestPause: round(longestPause),
    updates: loading.length,
    kilobytes: Math.round(loading.reduce((sum, frame) => sum + frame.bytes, 0) / 1024),
    jumps,
    keyMedian: round(median(keys)),
    keyWorst: round(keys.length === 0 ? null : Math.max(...keys)),
    longestBlock: exit === null ? null : Math.max(0, ...felt.map((block) => block.ms)),
    cpu: exit?.cpuMs ?? null,
    memoryMb: exit?.maxRssMb ?? null,
    work: exit?.instructions ? Math.round(exit.instructions / 1e6) : null,
  }
}

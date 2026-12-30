/**
 * How much the processor does for a run, counted in instructions. Unlike times and processor time
 * it is about the same on a busy computer as on a quiet one, so a few percent are a difference.
 * The picker's are read by pty-host.py, on macOS only.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const hasPerf = () =>
  spawnSync('perf', ['stat', '-x,', '-e', 'instructions:u', '--', 'true']).status === 0

/** `command`, and the instructions it runs written to the file `report`, where that can be done. */
export function counting(
  report: string,
  command: string[],
  platform: string = process.platform,
  perf = platform === 'linux' && hasPerf()
): string[] {
  if (platform === 'darwin') return ['/usr/bin/time', '-l', '-o', report, ...command]
  if (platform !== 'linux' || !perf) return command
  return ['perf', 'stat', '-x,', '-e', 'instructions:u', '-o', report, '--', ...command]
}

/** The number in a report of `time -l` or `perf stat -x,`, or null when there is none. */
export function instructionsIn(report: string): number | null {
  const found = /^ *(\d+) +instructions retired|^(\d+),[^,]*,instructions/m.exec(report)
  // 0 is a counter that does not count.
  return Number(found?.[1] ?? found?.[2] ?? 0) || null
}

export const readInstructions = (report: string) =>
  existsSync(report) ? instructionsIn(readFileSync(report, 'utf8')) : null

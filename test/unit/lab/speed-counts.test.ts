import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { standIn } from '../../helpers/inup-stand-in'
import { countPreset } from '../../lab/speed-counts.mts'
import { noTerminal } from '../../lab/terminal.mts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-counts-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const standInAt = (name: string, how?: Parameters<typeof standIn>[1]) =>
  standIn(join(home, name), how)

const why = noTerminal()
// Stand-ins in a real terminal, which takes longer on a slow computer.
const real = { timeout: 60_000, skip: Boolean(why) }
describe(`the counts of the speed check${why && `, skipped: ${why}`}`, real, () => {
  const count = (builds: [string, string][], more = {}) =>
    countPreset('current', builds, { native: false, quietMs: 100, ...more })

  it('are the requests, those in a row, and what a picker began before its first lookup', async () => {
    const rows = await count([
      ['release', standInAt('release.js', { rounds: [2, 1] })],
      ['head', standInAt('head.js', { rounds: [1, 1], starts: ['check', 'screen', 'lookup'] })],
    ])
    const of = (mode: string, name: string) =>
      rows.find((row) => row.mode === mode && row.count === name)?.of
    for (const mode of ['first', 'repeated', 'picker first', 'picker repeated']) {
      expect(of(mode, 'requests')).toEqual({ release: 3, head: 2 })
      expect(of(mode, 'in-a-row')).toEqual({ release: 2, head: 2 })
    }
    for (const mode of ['picker first', 'picker repeated']) {
      expect(of(mode, 'screen-first')).toEqual({ release: 0, head: 1 })
      expect(of(mode, 'check-first')).toEqual({ release: 0, head: 1 })
    }
    expect(of('first', 'screen-first')).toBeUndefined()
    expect(rows).toHaveLength(12)
  })

  it.each(['lookup', 'screen', 'check'])(
    'cannot be measured for a picker that never gets to its %s',
    async (missing) => {
      const starts = ['lookup', 'screen', 'check'].filter((step) => step !== missing)
      const build = standInAt('head.js', { starts })
      // Where it never draws there is nothing to wait for, so it gets a short while.
      const waitMs = missing === 'screen' ? 3000 : undefined
      await expect(count([['head', build]], { waitMs })).rejects.toThrow(
        missing === 'screen' ? 'the list' : missing
      )
    }
  )
})

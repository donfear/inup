import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { standIn } from '../../helpers/inup-stand-in'
import { type Accepted, check } from '../../lab/speed-check.mts'
import { noTerminal } from '../../lab/terminal.mts'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-counts-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const standInAt = (name: string, how?: Parameters<typeof standIn>[1], before?: string) =>
  standIn(join(home, name), how, before)

const anyTime: Accepted = {
  preset: 'current',
  upTo: 1_000_000,
  release: '1.9.2',
  reason: 'stand-ins do no work to speak of',
}

const why = noTerminal()
// Each check starts a stand-in in a terminal several times over, for two or three builds.
const slow = { timeout: 90_000, skip: Boolean(why) }
describe(`the counts of the speed check${why && `, skipped: ${why}`}`, slow, () => {
  const counting = (
    builds: { release: string; base?: string; head: string },
    { accepted = [] as Accepted[], ...more } = {}
  ) =>
    check({
      builds,
      release: '1.9.2',
      presets: ['current'],
      runs: 1,
      // These tests are about the counts: no difference in time between stand-ins fails them.
      accepted: [anyTime, ...accepted],
      acceptedBefore: [],
      native: false,
      counts: { quietMs: 100 },
      ...more,
    })
  /** The cells of one row of the table of counts. */
  const counted = (summary: string, mode: string) =>
    summary
      .split('\n')
      .find((line) => line.startsWith(`| current | ${mode} |`) && !line.includes(' ms |'))
      ?.split('|')
      .slice(3, -1)
      .map((cell) => cell.trim())

  it('are shown for each run, and pass two equal builds', async () => {
    const cli = standInAt('same.js', { rounds: [2, 1] })
    const { failed, summary } = await counting({ release: cli, base: cli, head: cli })
    expect(failed).toBe(false)
    expect(counted(summary, 'first')).toEqual(['3, 3 → 3', '2, 2 → 2', '', '', 'ok'])
    expect(counted(summary, 'repeated')).toEqual(['3, 3 → 3', '2, 2 → 2', '', '', 'ok'])
    for (const mode of ['picker first', 'picker repeated']) {
      expect(counted(summary, mode)).toEqual([
        '3, 3 → 3',
        '2, 2 → 2',
        'no, no → no',
        'no, no → no',
        'ok',
      ])
    }
  })

  it.each([
    ['asks for the advisories once more', { rounds: [3] }, 'first', 0, '2 → 3, again 3'],
    [
      'waits for an answer before the next request',
      { rounds: [1, 1] },
      'repeated',
      1,
      '1 → 2, again 2',
    ],
    [
      'draws before it looks up',
      { starts: ['screen', 'lookup', 'check'] },
      'picker first',
      2,
      'no → yes, again yes',
    ],
    [
      'asks for a newer inup first',
      { starts: ['check', 'lookup', 'screen'] },
      'picker repeated',
      3,
      'no → yes, again yes',
    ],
  ])('fail a build that %s', async (_, change, mode, column, cell) => {
    const release = standInAt('release.js', { rounds: [2] })
    const head = standInAt('head.js', { rounds: [2], ...change })
    const { failed, summary } = await counting({ release, head })
    expect(failed).toBe(true)
    expect(counted(summary, mode)?.[column]).toBe(cell)
    expect(counted(summary, mode)?.at(-1)).toBe('**more**')
    expect(summary).toContain('accepted-slowdowns.json')
  })

  it('fail one that does more than the commit before, whatever the release did', async () => {
    const slow = standInAt('slow.js', { rounds: [1, 1] })
    const fast = standInAt('fast.js', { rounds: [2] })
    const { failed } = await counting({ release: slow, base: fast, head: slow })
    expect(failed).toBe(true)
  })

  it('pass a build that does less', async () => {
    const slow = standInAt('slow.js', { rounds: [1, 1, 1], starts: ['check', 'screen', 'lookup'] })
    const fast = standInAt('fast.js')
    const { failed, summary } = await counting({ release: slow, base: slow, head: fast })
    expect(failed).toBe(false)
    expect(counted(summary, 'picker first')?.at(-1)).toBe('ok')
  })

  it('pass what was accepted, show why, and suggest the entry that would', async () => {
    const release = standInAt('release.js')
    const head = standInAt('head.js', { rounds: [1, 1] })
    const refused = await counting({ release, head })
    const suggested = JSON.parse(refused.summary.split('```json')[1].split('```')[0])
    expect(suggested).toContainEqual({
      preset: 'current',
      mode: 'first',
      count: 'requests',
      upTo: 2,
      release: '1.9.2',
      reason: '',
    })
    const accepted = suggested.map((one: Accepted) => ({ ...one, reason: 'finds the fix' }))
    const { failed, summary } = await counting({ release, head }, { accepted })
    expect(failed).toBe(false)
    expect(summary).toContain('accepted: finds the fix')
    // An entry for less than it takes passes nothing.
    const tighter = accepted.map((one: Accepted) => ({ ...one, upTo: 1 }))
    expect((await counting({ release, head }, { accepted: tighter })).failed).toBe(true)
  })

  it('count again what is more, and pass it when it is not the second time', async () => {
    const counter = JSON.stringify(join(home, 'started'))
    // Waits for an answer the first time it is started in a terminal only.
    const head = standInAt(
      'once.js',
      {},
      `if (process.stdout.isTTY && !fs.existsSync(${counter})) {
         fs.writeFileSync(${counter}, '')
         rounds = [1, 1]
       }`
    )
    const { failed, summary } = await counting({ release: standInAt('release.js'), head })
    expect(failed).toBe(false)
    expect(summary).toContain('again')
  })

  it.each(['lookup', 'screen', 'check'])(
    'cannot be measured for a picker that never gets to its %s',
    async (missing) => {
      const starts = ['lookup', 'screen', 'check'].filter((step) => step !== missing)
      const head = standInAt('head.js', { starts })
      // Nothing to wait for where it never draws, so it gets a short while.
      await expect(
        counting(
          { release: standInAt('release.js'), head },
          { counts: { quietMs: 100, waitMs: 3000 } }
        )
      ).rejects.toThrow(missing === 'screen' ? 'the list' : missing)
    }
  )
})

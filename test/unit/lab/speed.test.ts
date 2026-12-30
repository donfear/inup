import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LabApp } from '../../lab/app.mts'
import { measure, table } from '../../lab/speed.mts'
import { noTerminal } from '../../lab/terminal.mts'

describe.skipIf(noTerminal())('measure', () => {
  const stub = join(tmpdir(), `inup-lab-old-${process.pid}.js`)

  it('leaves a blank for a flag that an older build does not have, and stops on an error', async () => {
    writeFileSync(
      stub,
      `console.error("error: unknown option '--agent'")
       process.exitCode = process.argv.includes('--agent') ? 2 : 1`
    )
    const app = await LabApp.prepare({ preset: 'current', cli: stub })
    expect(await measure(app, '--agent')).toEqual({})
    expect(await measure(app, '--check')).toMatchObject({ loaded: expect.any(Number) })
    writeFileSync(stub, 'process.exitCode = 2')
    await expect(measure(app, '--json')).rejects.toThrow('--json: ')
    await app.close()
    rmSync(stub)
  })
})

describe('table', () => {
  const run = (loaded: number, work: number | null) => ({ loaded, work })

  it('shows the medians of both builds side by side, and what this one does more', () => {
    const text = table(
      [
        { mode: '--json', build: 0, metrics: run(120, 1500) },
        { mode: '--json', build: 0, metrics: run(100, 1360) },
        { mode: '--json', build: 0, metrics: run(110, 1370) },
        { mode: '--json', build: 1, metrics: run(100, 1000) },
      ],
      2
    )
    expect(text).toMatch(/--json +loaded +110 ms \| +100 ms +\+10%/)
    expect(text).toMatch(/--json +work +1370 M \| +1000 M +\+37%/)
  })

  it('leaves out what was not measured, and compares nothing with nothing', () => {
    const text = table([{ mode: '--json', build: 0, metrics: run(100, null) }], 1)
    expect(text).not.toContain('work')
    expect(text).not.toContain('%')
    expect(text).not.toContain('keyMedian')
  })
})

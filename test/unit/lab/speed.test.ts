import { execFile, execFileSync } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BUILT_CLI, LabApp } from '../../lab/app.mts'
import { compareBuilds } from '../../lab/hunt.mts'
import type { IssueStore } from '../../lab/issues.mts'
import { measure, speed, table } from '../../lab/speed.mts'
import { noTerminal } from '../../lab/terminal.mts'

const LAB = fileURLToPath(new URL('../../lab/cli.mts', import.meta.url))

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

// The lab does not run on Windows, where the links would need rights.
describe.skipIf(process.platform === 'win32')('speed --against', () => {
  let root: string
  let other: string
  let printed: string[]

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-speed-')))
    mkdirSync(join(root, 'dist'))
    other = join(root, 'dist', 'cli.js')
    writeFileSync(other, '')
    writeFileSync(join(root, 'package.json'), '{ "name": "inup", "version": "0.0.1" }')
    printed = []
    vi.spyOn(console, 'log').mockImplementation((text) => void printed.push(text))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  /** Takes the place of the measuring: which build each sample would have run. */
  const record = () => {
    const ran: string[] = []
    const take = async (app: LabApp, mode: string) => {
      ran.push(`${mode} ${app.cli}`)
      return { loaded: 1 }
    }
    return { ran, take }
  }

  it('runs the build of each column in every sample, without --cli', async () => {
    const { ran, take } = record()
    await speed(['single'], { against: other, runs: 2 }, take)
    const here = realpathSync(BUILT_CLI)
    const modes = ['picker', '--json', '--check', '--agent']
    // Each build twice in a row, and the second time round the other one goes first.
    const inTurn = (builds: string[]) =>
      modes.flatMap((mode) => builds.flatMap((cli) => [`${mode} ${cli}`, `${mode} ${cli}`]))
    expect(ran).toEqual([...inTurn([here, other]), ...inTurn([other, here])])
  })

  it('says which file each column is, and which version', async () => {
    await speed(['single'], { against: other, runs: 1 }, record().take)
    expect(printed[0]).toMatch(/^this build: dist\/cli\.js \(\d+\.\d+\.\d+/)
    expect(printed[1]).toMatch(/^the other: {2}.*inup-speed-.*\/dist\/cli\.js \(0\.0\.1\)$/)
  })

  it('says which commit a build lies in, and whether that has changes', async () => {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=lab', '-c', 'user.email=lab@example.test', ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
      }).trim()
    git('init', '--quiet')
    git('add', '--all')
    git('commit', '--quiet', '--message', 'lab')
    const commit = git('rev-parse', '--short', 'HEAD')
    await speed(['single'], { cli: other, runs: 1 }, record().take)
    expect(printed[0]).toContain(`(0.0.1, checkout at ${commit})`)
    writeFileSync(other, '// changed')
    await speed(['single'], { cli: other, runs: 1 }, record().take)
    expect(printed.join('\n')).toContain(`(0.0.1, checkout at ${commit} with changes)`)
  })

  it('says only the file where nothing else is known', async () => {
    rmSync(join(root, 'package.json'))
    await speed(['single'], { cli: other, runs: 1 }, record().take)
    expect(printed[0]).toMatch(/dist\/cli\.js$/)
  })

  it.each(['the same path', 'a link to it', 'a second name of it'])(
    'refuses to compare a file with itself, given as %s',
    async (how) => {
      const second = join(root, 'dist', 'second.js')
      if (how === 'a link to it') symlinkSync(other, second)
      if (how === 'a second name of it') linkSync(other, second)
      const against = how === 'the same path' ? other : second
      const { ran, take } = record()
      await expect(speed(['single'], { cli: other, against, runs: 1 }, take)).rejects.toThrow(
        'same file'
      )
      expect(ran).toEqual([])
      const options = { cli: other, folder: join(root, 'evidence'), share: false }
      await expect(compareBuilds({} as IssueStore, [], against, options)).rejects.toThrow(
        'same file'
      )
    }
  )

  it.skipIf(noTerminal())(
    'ends with 2 when --against names this checkout’s build',
    async () => {
      const ended = await new Promise((resolve) => {
        execFile(
          process.execPath,
          [LAB, 'speed', 'single', '--against', BUILT_CLI, '--runs', '1'],
          { env: { PATH: process.env.PATH, HOME: root } },
          (error, stdout, stderr) => resolve([error?.code, stdout, stderr.trim()])
        )
      })
      expect(ended).toEqual([2, '', expect.stringContaining('same file')])
    },
    120_000
  )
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

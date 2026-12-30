import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CORE_ABI_VERSION,
  configureNativeCore,
  nativeTransport,
  setRustCoreEnvironment,
} from '../../../src/shared/registry/rust-core'
import { standIn } from '../../helpers/inup-stand-in'
import { LabApp } from '../../lab/app.mts'
import {
  type Accepted,
  check,
  difference,
  limitFor,
  PRESETS,
  parseAccepted,
} from '../../lab/speed-check.mts'
import { noTerminal } from '../../lab/terminal.mts'

const PROBE = fileURLToPath(new URL('../../lab/probe.cjs', import.meta.url))
const SCRIPT = fileURLToPath(new URL('../../lab/speed-check.mts', import.meta.url))
const LAB = fileURLToPath(new URL('../../lab', import.meta.url))
const ACCEPTED = fileURLToPath(new URL('../../lab/accepted-slowdowns.json', import.meta.url))

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-check-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function program(name: string, text: string): string {
  const cli = join(home, name)
  writeFileSync(cli, text)
  return cli
}

/** Stands in for inup: takes the processor for `ms` milliseconds and reports as `--json` does. */
const busy = (ms: number, failed = 0) =>
  program(
    `busy-${ms}-${failed}.js`,
    `while (process.cpuUsage().user < ${ms * 1000});
     console.log(JSON.stringify({ summary: { total: 1, failed: ${failed} } }))`
  )

const entry: Accepted = { preset: 'huge', upTo: 30, release: '1.9.2', reason: 'reads the lockfile' }

describe('the accepted slowdowns', () => {
  it('are none in the repository that could not be read', () => {
    expect(() => parseAccepted(readFileSync(ACCEPTED, 'utf8'))).not.toThrow()
  })

  it('are read with their reasons', () => {
    const counted = { ...entry, count: 'in-a-row', mode: 'picker first', upTo: 2 }
    const both = [entry, { ...entry, preset: 'monorepo', mode: 'repeated' }, counted]
    expect(parseAccepted(JSON.stringify(both))).toEqual(both)
    expect(parseAccepted('[]')).toEqual([])
  })

  it.each([
    ['a list', {}],
    ['preset', [{ ...entry, preset: 'tiny' }]],
    ['mode', [{ ...entry, mode: 'second' }]],
    ['upTo', [{ ...entry, upTo: '30' }]],
    ['upTo', [{ ...entry, upTo: 10 }]],
    ['release', [{ ...entry, release: '' }]],
    ['reason', [{ ...entry, reason: '  ' }]],
    ['upto', [{ ...entry, upto: 30 }]],
    ['entry 1', [null]],
    ['count', [{ ...entry, count: 'lookups' }]],
    ['upTo', [{ ...entry, count: 'requests', upTo: 2.5 }]],
    ['upTo', [{ ...entry, count: 'requests', upTo: 0 }]],
    ['mode', [{ ...entry, mode: 'picker first' }]],
  ])('are refused, not ignored, when %s is wrong', (what, content) => {
    expect(() => parseAccepted(JSON.stringify(content))).toThrow(what)
  })

  it('raise the limit while the release they were written for is the last one', () => {
    const limit = (release: string, accepted = [entry]) =>
      limitFor({ preset: 'huge', mode: 'first' }, 'release', release, accepted, accepted).limit
    expect(limit('1.9.2')).toBe(30)
    expect(limit('1.9.3')).toBe(10)
    expect(limit('1.9.2', [{ ...entry, preset: 'monorepo' }])).toBe(10)
    expect(limit('1.9.2', [{ ...entry, mode: 'repeated' }])).toBe(10)
    // One for a count says nothing about the time.
    expect(limit('1.9.2', [{ ...entry, count: 'requests' }])).toBe(10)
  })

  it('are for one count, and for every run of it unless they name one', () => {
    const counted: Accepted = { ...entry, count: 'in-a-row', upTo: 2 }
    const limit = (row: Parameters<typeof limitFor>[0], accepted = [counted]) =>
      limitFor(row, 'release', '1.9.2', accepted, []).reason
    expect(limit({ preset: 'huge', mode: 'first', count: 'in-a-row' })).toBe(entry.reason)
    expect(limit({ preset: 'huge', mode: 'picker repeated', count: 'in-a-row' })).toBe(entry.reason)
    expect(limit({ preset: 'huge', mode: 'first', count: 'requests' })).toBeUndefined()
    expect(limit({ preset: 'huge', mode: 'first' })).toBeUndefined()
  })

  it('count against the commit before only while it does not have them yet', () => {
    const against = (before: Accepted[]) =>
      limitFor({ preset: 'huge', mode: 'first' }, 'base', '1.9.2', [entry], before)
    expect(against([])).toEqual({ limit: 30, reason: entry.reason })
    // Merged: the commit before has it in already, and may not be slowed down by it again.
    expect(against([entry])).toEqual({ limit: 10 })
    // Also with other words for it: it is the same slowdown.
    expect(against([{ ...entry, reason: 'reads it, to tell the versions' }])).toEqual({ limit: 10 })
    expect(against([{ ...entry, upTo: 20 }])).toEqual({ limit: 30, reason: entry.reason })
  })
})

describe('the difference between two builds', () => {
  it('is the middle one of the runs that took turns', () => {
    expect(difference([110, 120, 300], [100, 100, 100])).toBeCloseTo(20)
    expect(difference([90, 90, 90], [100, 100, 100])).toBeCloseTo(-10)
  })
})

const why = noTerminal()
describe.skipIf(why)(`the speed check${why && `, skipped: ${why}`}`, () => {
  const run = (builds: { release: string; base?: string; head: string }, more = {}) =>
    check({
      builds,
      release: '1.9.2',
      presets: ['current'],
      runs: 3,
      accepted: [],
      acceptedBefore: [],
      native: false,
      ...more,
    })

  it('passes a build that takes as long as the two it is compared with', async () => {
    const cli = busy(150)
    const { failed, summary } = await run({ release: cli, base: cli, head: cli })
    expect(failed).toBe(false)
    expect(summary).toContain('| current | first |')
    expect(summary).toContain('| current | repeated |')
  })

  it.each(['release', 'base'] as const)('fails one that is slower than the %s', async (which) => {
    const [fast, slow] = [busy(100), busy(250)]
    const builds = { release: slow, base: slow, head: slow, [which]: fast }
    const { failed, summary } = await run(builds)
    expect(failed).toBe(true)
    expect(summary).toContain('slower')
    expect(summary).toContain('accepted-slowdowns.json')
  })

  it('passes a row that is over the limit only the first time it is measured', async () => {
    // Slow in the six runs of the first round: three times, first and repeated.
    const counter = join(home, 'runs')
    const head = program(
      'unlucky.js',
      `const fs = require('node:fs')
       const file = ${JSON.stringify(counter)}
       const run = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0
       fs.writeFileSync(file, String(run + 1))
       while (process.cpuUsage().user < (run < 6 ? 250000 : 100000));
       console.log(JSON.stringify({ summary: { total: 1, failed: 0 } }))`
    )
    const { failed, summary } = await run({ release: busy(100), head })
    expect(failed).toBe(false)
    expect(summary).toContain(', again ')
  })

  it('suggests a limit that the higher of the two measurements stays under', async () => {
    // Twice as slow the second time it is measured as the first.
    const counter = join(home, 'runs')
    const head = program(
      'worse.js',
      `const fs = require('node:fs')
       const file = ${JSON.stringify(counter)}
       const run = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0
       fs.writeFileSync(file, String(run + 1))
       while (process.cpuUsage().user < (run < 6 ? 200000 : 500000));
       console.log(JSON.stringify({ summary: { total: 1, failed: 0 } }))`
    )
    const { summary } = await run({ release: busy(100), head })
    const [first] = JSON.parse(summary.split('```json')[1].split('```')[0])
    // The first measurement alone would suggest 105 at the most.
    expect(first.upTo).toBeGreaterThan(150)
  })

  it('passes what was accepted, and shows why', async () => {
    const accepted = [{ ...entry, preset: 'current', upTo: 1000 }]
    const builds = { release: busy(100), head: busy(250) }
    const { failed, summary } = await run(builds, { accepted })
    expect(failed).toBe(false)
    expect(summary).toContain(entry.reason)
  })

  it('stops at a build that could not look everything up', async () => {
    const builds = { release: busy(50), head: busy(50, 2) }
    await expect(run(builds)).rejects.toThrow('2 lookups failed')
  })

  it('stops at a build whose audit fails', async () => {
    const head = program(
      'unaudited.js',
      `console.log(JSON.stringify({ summary: { total: 1, failed: 0, auditFailed: 3 } }))`
    )
    await expect(run({ release: busy(50), head })).rejects.toThrow(
      '3 packages could not be audited'
    )
  })

  /** A stand-in that asks the registry of the project about these, as inup would. */
  const asking = (name: string, paths: string[]) =>
    program(
      name,
      `const { readFileSync } = require('node:fs')
       const registry = /registry=(\\S+)\\//.exec(readFileSync('.npmrc', 'utf8'))[1]
       const ask = (path) => fetch(registry + '/' + path, path.startsWith('-/')
         ? { method: 'POST', body: '{}' } : {}).then((answer) => answer.text())
       Promise.all(${JSON.stringify(paths)}.map(ask)).then(() =>
         console.log(JSON.stringify({ summary: { total: 2, failed: 0, auditFailed: 0 } })))`
    )
  const ADVISORIES = '-/npm/v1/security/advisories/bulk'

  it.each([
    ['a package', ['react', ADVISORIES], 'lodash'],
    ['the advisories', ['react', 'lodash'], 'advisories'],
  ])('stops at a build that does not ask about %s', async (_, paths, missed) => {
    const release = asking('all.js', ['react', 'lodash', ADVISORIES])
    const head = asking('less.js', paths)
    await expect(run({ release, head })).rejects.toThrow(missed)
    await expect(run({ release: head, base: release, head })).rejects.toThrow(missed)
    // The other way round is more work, not less.
    await expect(run({ release: head, head: release })).resolves.toBeDefined()
  })

  it('stops at a build that ran without the native core it was to use', async () => {
    const cli = busy(50)
    await expect(run({ release: cli, head: cli }, { native: true })).rejects.toThrow('native core')
  })

  it('leaves a project that asks the public registry asking it, with the native core', async () => {
    const app = await LabApp.prepare({ preset: 'release-age', native: true })
    expect(existsSync(join(app.directory, '.npmrc'))).toBe(false)
    await app.close()
  })

  it('has presets that the lab knows', async () => {
    for (const preset of PRESETS) await (await LabApp.prepare({ preset })).close()
  })

  it('ends with 1 for a slower build, and puts the table into the summary of the job', () => {
    const installed = (name: string, ms: number) => {
      const root = join(home, name)
      mkdirSync(join(root, 'dist'), { recursive: true })
      writeFileSync(join(root, 'package.json'), '{ "version": "1.9.2" }')
      return standIn(join(root, 'dist', 'cli.js'), { ms })
    }
    const [fast, slow] = [installed('fast', 100), installed('slow', 250)]
    const job = join(home, 'job.md')
    const check = (head: string) =>
      spawnSync(
        process.execPath,
        [SCRIPT, '--release', fast, '--base', fast, '--head', head, '--runs', '1', '--quiet', '50'],
        { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: job } }
      )

    expect(check(slow).status).toBe(1)
    expect(readFileSync(job, 'utf8')).toContain('| release-age | repeated |')
    expect(readFileSync(job, 'utf8')).toContain('| release-age | picker first |')
    rmSync(job)
    expect(check(fast).status).toBe(0)
  }, 180_000)

  it('ends with 2 and says what is missing without the builds', () => {
    const link = join(home, 'linked')
    symlinkSync(LAB, link, 'junction')
    for (const script of [SCRIPT, join(link, 'speed-check.mts')]) {
      const result = spawnSync(process.execPath, [script], { encoding: 'utf8' })
      expect(result.status).toBe(2)
      expect(result.stderr).toContain('--release')
    }
  })
})

describe('the probe', () => {
  /** Runs a program under the probe, with a `dlopen` that stands in for loading the core. */
  function under(core: string, script: string, native = true) {
    const stub = program('stub.cjs', `process.dlopen = (module) => { module.exports = ${core} }`)
    const cli = program(
      'cli.js',
      `const module_ = { exports: {} }
       const load = () => (process.dlopen(module_, 'core.node'), module_.exports)
       ;(async () => { ${script} })().catch((error) => console.log(error.message))`
    )
    const report = join(home, 'probe.json')
    const run = spawnSync(process.execPath, ['--require', stub, '--require', PROBE, cli], {
      encoding: 'utf8',
      env: {
        ...{ PATH: process.env.PATH, INUP_LAB_CLI: cli, INUP_LAB_PROBE: report },
        INUP_LAB_ORIGIN: 'http://127.0.0.1:1',
        ...(native && { INUP_LAB_NATIVE: '1' }),
      },
    })
    return {
      said: run.stdout.trim(),
      isNative: JSON.parse(readFileSync(report, 'utf8')).isNative,
    }
  }

  const CORE = `{
    abiVersion: () => 3,
    decodePackument: async () => 'decoded',
    fetchPackument: async (request) => ({ kind: request.kind ?? 'success', url: request.url }),
  }`

  it('keeps the native core off unless a run asks for it', () => {
    expect(under(CORE, 'load()', false)).toEqual({
      said: 'the lab runs without the native core',
      isNative: false,
    })
  })

  it('says that inup took the core once it gets ready to fetch with it', () => {
    expect(under(CORE, 'load().abiVersion()').isNative).toBe(false)
    expect(under(CORE, 'load().fetchPackument').isNative).toBe(true)
  })

  it('takes that back when the core leaves a fetch to inup', () => {
    const script = `const core = load()
      await core.fetchPackument({ url: 'http://127.0.0.1:1/x', kind: 'fallback' })
      core.fetchPackument`
    expect(under(CORE, script).isNative).toBe(false)
  })

  it.each([
    ['takes', {}, true],
    ['turns down for its ABI', { abiVersion: () => -1 }, false],
    ['turns down for what it lacks', { decodePackument: undefined }, false],
  ])('says whether inup, as it is, %s the core', (_, change, expected) => {
    const { throughTheLab } = createRequire(import.meta.url)(PROBE)
    let taken = false
    const core = {
      abiVersion: () => CORE_ABI_VERSION,
      decodePackument: async () => '',
      fetchPackument: async () => ({}),
      cancelFetch: () => {},
      takeReceivedBytes: () => 0,
      ...change,
    }
    const load = () => throughTheLab(core, 'http://127.0.0.1:1', (is: boolean) => (taken = is))
    try {
      setRustCoreEnvironment({ load, host: { platform: 'darwin', arch: 'arm64', isMusl: false } })
      configureNativeCore({ enabled: true, download: false })
      expect(nativeTransport() !== null).toBe(expected)
      expect(taken).toBe(expected)
    } finally {
      configureNativeCore({ enabled: false })
      setRustCoreEnvironment(null)
    }
  })

  it('hears each fetch that the core is asked for', async () => {
    const { throughTheLab } = createRequire(import.meta.url)(PROBE)
    let asked = 0
    const core = { fetchPackument: async () => ({ kind: 'success' }) }
    const taken = throughTheLab(
      core,
      'http://127.0.0.1:1',
      () => {},
      () => asked++
    )
    await taken.fetchPackument({ url: 'http://127.0.0.1:1/react' })
    await taken.fetchPackument({ url: 'https://registry.npmjs.org/react' })
    expect(asked).toBe(2)
  })

  it('points what the core is asked to fetch from a public host at the lab', () => {
    const asked = (url: string) =>
      under(CORE, `console.log((await load().fetchPackument({ url: '${url}' })).url)`).said
    expect(asked('https://registry.npmjs.org/@types%2fnode')).toBe(
      'http://127.0.0.1:1/__host/registry.npmjs.org/@types%2fnode'
    )
    expect(asked('http://127.0.0.1:1/react')).toBe('http://127.0.0.1:1/react')
  })
})

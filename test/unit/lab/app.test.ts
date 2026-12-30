import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { countsInstructions } from '../../helpers/counters'
import { closeAll, LabApp } from '../../lab/app.mts'
import { checkOutside } from '../../lab/checks.mts'
import { play } from '../../lab/scenarios.mts'
import { noTerminal, sleep } from '../../lab/terminal.mts'

const LAB = fileURLToPath(new URL('../../lab/cli.mts', import.meta.url))

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-lab-test-'))
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

/** Something to run instead of inup. */
function program(text: string): string {
  const cli = join(home, 'cli.js')
  writeFileSync(cli, text)
  return cli
}

const why = noTerminal()
describe.skipIf(why)(`the lab${why && `, skipped: ${why}`}`, () => {
  it('sets up a git repository without the settings of whoever runs it', async () => {
    writeFileSync(join(home, '.gitconfig'), '[init]\n  defaultBranch = from-home\n')
    vi.stubEnv('HOME', home)
    const app = await LabApp.prepare({ preset: 'current', dirty: true })
    expect(readFileSync(join(app.directory, '.git', 'HEAD'), 'utf8')).not.toContain('from-home')
    await app.close()
  })

  it('names no registry where the project asks the public one, which it stands in for', async () => {
    const app = await LabApp.prepare({ preset: 'cooldown' })
    const { stdout } = await app.headless(['--json'])
    expect(stdout).toContain('"heldByCooldown"')
    expect(existsSync(join(app.directory, '.npmrc'))).toBe(false)
    const lookups = app.registry.requests.filter((one) => one.path.includes('registry.npmjs.org'))
    expect(lookups.map((one) => one.status)).toContain(206)
    expect(checkOutside(app)).toEqual([])
    await app.close()
  })

  it('lets nothing but its own servers be reached, and keeps the native core off', async () => {
    const cli = program(`
      require('node:net').connect(9, 'example.invalid').on('error', () => {})
      try { process.dlopen({}, 'core.node') } catch (error) { console.log(error.message) }`)
    const app = await LabApp.prepare({ preset: 'current', cli })
    const { stdout } = await app.headless([])
    expect(stdout.trim()).toBe('the lab runs without the native core')
    expect(checkOutside(app)).toEqual([
      { check: 'left-the-machine', detail: 'inup connected to example.invalid' },
    ])
    await app.close()
  })

  it('ends a scenario that hangs, and says so', async () => {
    const cli = program('process.stdin.resume()')
    let directory = ''
    const { findings } = await play({ preset: 'current', cli, limitMs: 300 }, async (app) => {
      directory = app.directory
      await app.terminal.exited
      return undefined
    })
    expect(findings).toMatchObject([{ check: 'stuck', detail: 'still running after 0.3 s' }])
    expect(existsSync(directory)).toBe(false)
  })

  it('leaves no folder, no process and no traceback behind after Ctrl+C', async () => {
    const started = join(home, 'started')
    const cli = program(`
      require('node:fs').writeFileSync(${JSON.stringify(started)}, process.pid + ' ' + process.cwd())
      process.stdin.resume()`)
    const lab = spawn(process.execPath, [LAB, 'keys', '--cli', cli], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    for (const stream of [lab.stdout, lab.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk
      })
    }
    while (!existsSync(started) || !readFileSync(started, 'utf8')) await sleep(10)
    const ended = new Promise((resolve) => lab.on('close', resolve))
    // Ctrl+C goes to every process of the group. Here the ones that the lab started get it first.
    spawnSync('pkill', ['-INT', '-P', String(lab.pid)])
    await sleep(100)
    process.kill(-(lab.pid as number), 'SIGINT')
    expect(await ended).toBe(130)
    expect(output).toBe('')
    const [pid, directory] = readFileSync(started, 'utf8').split(' ')
    expect(existsSync(directory)).toBe(false)
    expect(() => process.kill(Number(pid), 0)).toThrow('ESRCH')
  })

  it.each([
    ['looks up first', ['lookup', 'screen', 'check'], ['lookup', 'screen', 'check']],
    ['draws and checks first', ['screen', 'check', 'lookup'], ['screen', 'check', 'lookup']],
  ])('writes down the order in which a picker that %s starts', async (_, does, order) => {
    const cli = program(`
      const { request } = require('node:http')
      const registry = /registry=(\\S+)\\//.exec(require('node:fs').readFileSync('.npmrc', 'utf8'))[1]
      const steps = {
        // As inup asks for a package: not through fetch.
        lookup: () => new Promise((done) =>
          require('node:http').request(registry + '/react', (answer) => answer.resume().on('end', done)).end()),
        // Escapes alone draw nothing.
        screen: () => process.stdout.write('\\x1b[?25l\\x1b]0;title\\x07\\n') && process.stdout.write('list'),
        check: () => fetch('https://registry.npmjs.org/inup/latest').then((answer) => answer.text()),
      }
      ;(async () => {
        for (const step of ${JSON.stringify(does)}) await steps[step]()
        process.exit(0)
      })()`)
    const app = await LabApp.prepare({ preset: 'current', cli })
    app.start()
    await app.terminal.ended(10_000)
    expect(app.startOrder()).toEqual(order)
    await app.close()
  })

  it('counts the work of a run without a terminal', async () => {
    const cli = program('for (let i = 0, sum = 0; i < 2e7; i++) sum += i')
    const app = await LabApp.prepare({ preset: 'current', cli })
    const run = await app.headless([], { count: true })
    expect(run.exitCode).toBe(0)
    expect(run.cpuMs).toBeGreaterThan(0)
    expect(run.memoryMb).toBeGreaterThan(10)
    if (countsInstructions) expect(run.instructions).toBeGreaterThan(2e7)
    // A virtual Mac has no counter, and then none is reported: not 0.
    else if (process.platform === 'darwin')
      expect(run.instructions ?? Infinity).toBeGreaterThan(2e7)
    await app.close()
  })

  it('starts over for another build: an empty home, and the project as it was', async () => {
    const app = await LabApp.prepare({ preset: 'current' })
    const cli = program(`
      const fs = require('node:fs')
      const cached = process.env.HOME + '/cached'
      console.log(fs.existsSync(cached), fs.readFileSync('package.json', 'utf8').length)
      fs.writeFileSync(cached, '')
      fs.writeFileSync('package.json', '{}')`)
    app.fresh(cli)
    const first = (await app.headless([])).stdout
    expect(first).toMatch(/^false /)
    expect((await app.headless([])).stdout).toBe('true 2\n')
    app.fresh(cli)
    expect((await app.headless([])).stdout).toBe(first)
    await app.close()
  })

  it('writes the build output of a preset, and commits the rest to git', async () => {
    const project = {
      files: { 'package.json': '{}\n', '.gitignore': 'target/\n' },
      output: ['target/a/x.o', 'target/b/x.o'],
      git: true,
      packages: [],
      rows: [],
    }
    const app = await LabApp.prepare({ preset: 'mine' }, project)
    expect(existsSync(join(app.directory, 'target/b/x.o'))).toBe(true)
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd: app.directory, encoding: 'utf8' }).stdout
    expect(git('status', '--porcelain')).toBe('')
    expect(git('ls-files')).toContain('package.json')
    expect(git('ls-files')).not.toContain('target')
    await app.close()
  })

  it('closes everything that is open at once, and starts nothing after that', async () => {
    const apps = await Promise.all([1, 2].map(() => LabApp.prepare({ preset: 'current' })))
    await closeAll()
    expect(apps.map((app) => existsSync(app.directory))).toEqual([false, false])
    await expect(LabApp.prepare({ preset: 'current' })).rejects.toThrow('the lab was stopped')
  })
})

it.skipIf(process.platform === 'win32')('refuses at once what can not work', async () => {
  const refused = (args: string[], PATH = process.env.PATH) =>
    new Promise((resolve) => {
      execFile(process.execPath, [LAB, ...args], { env: { PATH } }, (error, _, stderr) =>
        resolve([error?.code, stderr.trim()])
      )
    })
  const [python, seeds, jobs] = await Promise.all([
    refused(['keys'], '/nowhere'),
    refused(['fuzz', '--seeds', 'abc']),
    refused(['upgrades', '--jobs', '0']),
  ])
  expect(python).toEqual([2, 'the lab needs python3 in the PATH, 3.9 or newer'])
  if (why) return // Then that is all it ever says.
  expect(seeds).toEqual([2, '--seeds takes a whole number from 1 up, not "abc"'])
  expect(jobs).toEqual([2, '--jobs takes a whole number from 1 up, not "0"'])
})

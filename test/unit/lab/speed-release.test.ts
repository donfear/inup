import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const SCRIPT = fileURLToPath(new URL('../../lab/speed-release.mts', import.meta.url))
const WORKFLOW = fileURLToPath(new URL('../../../.github/workflows/speed.yml', import.meta.url))

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-release-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

// The stand-in for npm is a shell script. Each case starts Node and the shell, which takes longer on
// a slow computer.
const shell = { timeout: 60_000, skip: process.platform === 'win32' }
describe('the release that the speed is compared with', shell, () => {
  const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
  const read = (name: string) =>
    existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : ''

  /** Runs the script with an npm whose first `failing.times` calls of one command fail. */
  function install(failing = { command: 'none', times: 0 }, env: Record<string, string> = {}) {
    const npm = join(home, 'bin', 'npm')
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(
      npm,
      `#!/bin/sh
       echo "$*" >> "${join(home, 'calls')}"
       if [ "$1" = ${failing.command} ] && [ $(grep -c "^$1 " "${join(home, 'calls')}") -le ${failing.times} ]; then
         echo "npm error network" >&2
         exit 1
       fi
       if [ "$1" = view ]; then echo 1.9.3; exit 0; fi
       prefix=$3
       for wanted in "$@"; do
         case "$wanted" in
           inup-*@*)
             name=\${wanted%@*}
             mkdir -p "$prefix/node_modules/inup/dist" "$prefix/node_modules/$name"
             [ -n "$NO_CORE" ] || echo core > "$prefix/node_modules/$name/inup.test.node" ;;
         esac
       done`
    )
    chmodSync(npm, 0o755)
    return spawnSync(process.execPath, [SCRIPT, join(home, 'builds'), '--wait', '1'], {
      encoding: 'utf8',
      env: {
        PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}`,
        GITHUB_ENV: join(home, 'env'),
        GITHUB_STEP_SUMMARY: join(home, 'summary'),
        ...env,
      },
    })
  }
  const core = (build: string) =>
    read(join('builds', build, 'node_modules', 'inup', 'native', 'out', 'inup.test.node'))

  it('is the latest on npm, installed with its native core', () => {
    const run = install()
    expect(run.status, run.stderr).toBe(0)
    expect(read('env')).toBe('RELEASE=1.9.3\n')
    expect(core('release')).toBe('core\n')
    expect(calls()).toHaveLength(2)
    expect(calls()[1]).toContain('inup@1.9.3 ')
    expect(calls()[1]).toContain('--ignore-scripts')
    expect(core('head')).toBe('')
  })

  it('takes the versions that were asked for', () => {
    expect(install(undefined, { RELEASE: '1.9.1', HEAD_VERSION: '1.9.2' }).status).toBe(0)
    expect(read('env')).toBe('RELEASE=1.9.1\n')
    expect(calls().map((call) => /inup@(\S+)/.exec(call)?.[1])).toEqual(['1.9.1', '1.9.2'])
    expect([core('release'), core('head')]).toEqual(['core\n', 'core\n'])
  })

  it.each(['view', 'install'])('tries npm %s again when it fails', (command) => {
    const run = install({ command, times: 2 })
    expect(run.status, run.stderr).toBe(0)
    expect(read('env')).toBe('RELEASE=1.9.3\n')
    expect(calls().filter((call) => call.startsWith(command))).toHaveLength(3)
  })

  it.each(['view', 'install'])(
    'ends without failing and says nothing was checked when npm %s keeps failing',
    (command) => {
      const run = install({ command, times: 99 })
      expect(run.status, run.stderr).toBe(0)
      expect(run.stdout).toContain('::warning title=Speed NOT checked::')
      expect(read('summary')).toContain('The speed of this change was NOT checked')
      expect(read('summary')).toContain('npm error network')
      expect(read('env')).toBe('SPEED_SKIPPED=true\n')
      expect(calls().filter((call) => call.startsWith(command))).toHaveLength(3)
    }
  )

  it.each(['view', 'install'])('stops a release when npm %s keeps failing', (command) => {
    const run = install({ command, times: 99 }, { FOR_RELEASE: 'true' })
    expect(run.status, run.stderr).toBe(2)
    expect(run.stdout).not.toContain('::warning')
    expect(read('summary')).toContain('NOT measured')
    expect(read('summary')).toContain('npm error network')
    expect(read('env')).toBe('')
  })

  it('fails when the release has no native core to copy', () => {
    const run = install(undefined, { NO_CORE: '1' })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain('has no native core')
    expect(read('summary')).toContain('has no native core')
  })

  it('ends with 2 and says how it is used', () => {
    const run = spawnSync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: join(home, 'summary') },
    })
    expect(run.status).toBe(2)
    expect(read('summary')).toContain('speed-release.mts <')
  })
})

describe('the speed workflow', () => {
  const steps: { name: string; if?: string; run?: string }[] = parse(readFileSync(WORKFLOW, 'utf8'))
    .jobs.speed.steps
  const at = steps.findIndex((step) => step.run?.includes('test/lab/speed-release.mts'))

  it('gets the release with speed-release.mts, and does nothing more without it', () => {
    expect(at).toBeGreaterThan(0)
    // What runs only when the job has failed has nothing to measure with anyway.
    const after = steps.slice(at + 1).filter((step) => !step.if?.includes('failure()'))
    expect(after.length).toBeGreaterThan(3)
    for (const step of after) expect(step.if, step.name).toContain("env.SPEED_SKIPPED != 'true'")
  })
})

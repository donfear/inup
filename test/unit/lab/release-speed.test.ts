import { execFileSync, spawnSync } from 'node:child_process'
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
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/**
 * The Release workflow can't be run here, and nobody should run it to find out. These read it and
 * the speed check it calls, and run the scripts of their steps.
 */
interface Step {
  name?: string
  if?: string
  run?: string
}

const file = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../.github/workflows/${name}`, import.meta.url)),
    'utf8'
  )
const release = parse(file('release.yml'))
const speed = parse(file('speed.yml'))
const releaseSteps: Step[] = release.jobs.release.steps
const speedSteps: Step[] = speed.jobs.speed.steps

/** The one step whose script or condition has this in it. */
function step(steps: Step[], part: string): Step {
  const found = steps.filter((one) => `${one.if}\n${one.run}`.includes(part))
  expect(found, part).toHaveLength(1)
  return found[0]
}

/** A `${{ }}` of these workflows, which reads the same in JavaScript. */
function evaluate(text: string, context: Record<string, unknown>): unknown {
  const expression = /\$\{\{(.*)\}\}/.exec(text)?.[1]
  return new Function(...Object.keys(context), `return ${expression}`)(...Object.values(context))
}

describe('a release', () => {
  it('waits for the speed check of pull requests, which is told that it is for a release', () => {
    expect(Object.keys(release.jobs)).toEqual(['speed', 'release'])
    expect(release.jobs.speed.uses).toBe('./.github/workflows/speed.yml')
    expect(release.jobs.speed.with).toEqual({ for_release: true })
    expect(release.jobs.speed).not.toHaveProperty('if')
    expect(release.jobs.speed).not.toHaveProperty('needs')
    expect(release.jobs.release.needs).toBe('speed')
    expect(speed.on.workflow_call.inputs.for_release).toMatchObject({ type: 'boolean' })
  })

  it('is measured by a job that has no secret and cannot write', () => {
    expect(release.jobs.speed.permissions).toEqual({ contents: 'read' })
    expect(release.jobs.speed).not.toHaveProperty('secrets')
    expect(speed.permissions).toEqual({ contents: 'read' })
    expect(speed.jobs.speed).not.toHaveProperty('permissions')
    expect(file('speed.yml')).not.toMatch(/\bsecrets\s*[.:[]/)
  })

  // The release job restores caches, and it has a token that can write.
  it('is measured by a job that can only read the Actions cache', () => {
    expect(release.jobs.speed['cache-mode']).toBe('read')
    // A run on main still saves the native cores for the pull requests.
    expect(speed).not.toHaveProperty('cache-mode')
    expect(speed.jobs.speed).not.toHaveProperty('cache-mode')
  })

  it('goes without the check only when somebody ticks it', () => {
    const input = release.on.workflow_dispatch.inputs.ignore_speed_check
    expect(input).toMatchObject({ type: 'boolean', default: false })
    expect(input.description).toContain('slower')
    expect(input.description).toContain('cannot be measured')
  })

  // What the speed job ended with, whether the box is ticked, whether somebody cancelled the run.
  it.each([
    ['success', false, false, true],
    ['failure', false, false, false],
    ['cancelled', false, false, false],
    ['skipped', false, false, false],
    ['success', true, false, true],
    ['failure', true, false, true],
    ['cancelled', true, false, true],
    ['skipped', true, false, true],
    ['success', false, true, false],
    ['success', true, true, false],
    ['failure', true, true, false],
  ])('after a speed job that ended in %s, ticked %s, run cancelled %s: released %s', (...row) => {
    const [result, ticked, cancelled, released] = row
    const condition: string = release.jobs.release.if
    // Without a status function GitHub puts `success() &&` in front, and the box would do nothing.
    expect(condition).toContain('cancelled()')
    const goes = evaluate(condition, {
      cancelled: () => cancelled,
      needs: { speed: { result } },
      inputs: { ignore_speed_check: ticked },
    })
    expect(Boolean(goes)).toBe(released)
  })

  it('says so when it goes although the check did not pass', () => {
    const said = step(releaseSteps, "needs.speed.result != 'success'")
    expect(said.run).toContain('::warning')
    expect(said.run).toContain('GITHUB_STEP_SUMMARY')
  })
})

// The steps are shell scripts, and the stand-ins too. Git and Node take longer on a slow computer.
const shell = { timeout: 60_000, skip: process.platform === 'win32' }
describe('the steps of a release', shell, () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'inup-release-speed-test-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  const gitEnv = {
    ...{ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    ...{ GIT_AUTHOR_NAME: 'lab', GIT_AUTHOR_EMAIL: 'lab@example.test' },
    ...{ GIT_COMMITTER_NAME: 'lab', GIT_COMMITTER_EMAIL: 'lab@example.test' },
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...gitEnv } }).trim()
  const read = (name: string) =>
    existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : ''

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(home, path)), { recursive: true })
    writeFileSync(join(home, path), text)
  }

  function commit(files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) write(join('work', path), text)
    git(join(home, 'work'), 'add', '--all')
    git(join(home, 'work'), 'commit', '--quiet', '--allow-empty', '--message', 'lab')
  }

  /** A command that writes down what it was called with, and ends as `body` says. */
  function standIn(name: string, body = ''): void {
    write(join('bin', name), `#!/bin/sh\necho "$*" >> "${join(home, 'calls')}"\n${body}\n`)
    chmodSync(join(home, 'bin', name), 0o755)
  }

  /** As GitHub runs a step on Linux: `bash -e`. */
  const run = (script: string | undefined, env: Record<string, string>) =>
    spawnSync('bash', ['-e', '-c', script as string], {
      cwd: join(home, 'work'),
      encoding: 'utf8',
      env: {
        ...process.env,
        ...gitEnv,
        PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}`,
        RUNNER_TEMP: join(home, 'temp'),
        GITHUB_OUTPUT: join(home, 'output'),
        GITHUB_STEP_SUMMARY: join(home, 'summary'),
        FOR_RELEASE: '',
        HEAD_VERSION: '',
        ...env,
      },
    })

  function repository(): void {
    mkdirSync(join(home, 'work'))
    git(join(home, 'work'), 'init', '--quiet', '--initial-branch', 'main')
  }

  it('stops before the version is bumped when the branch is no longer what was measured', () => {
    repository()
    commit({ 'a.txt': 'measured' })
    git(home, 'clone', '--quiet', '--bare', 'work', 'origin.git')
    git(join(home, 'work'), 'remote', 'add', 'origin', join(home, 'origin.git'))
    const sha = git(join(home, 'work'), 'rev-parse', 'HEAD')
    const env = { GITHUB_SHA: sha, GITHUB_REF: 'refs/heads/main', GITHUB_REF_NAME: 'main' }
    const check = step(releaseSteps, 'ls-remote')
    expect(releaseSteps.indexOf(check)).toBeLessThan(
      releaseSteps.indexOf(step(releaseSteps, 'pnpm version'))
    )
    expect(run(check.run, env).status).toBe(0)

    commit({ 'a.txt': 'merged meanwhile' })
    git(join(home, 'work'), 'push', '--quiet', 'origin', 'main')
    git(join(home, 'work'), 'reset', '--quiet', '--hard', sha)
    const moved = run(check.run, env)
    expect(moved.status).toBe(1)
    expect(moved.stdout).toContain('::error')
    expect(moved.stdout).toContain('main moved')
    // Run again after the release was pushed, it must not send somebody to release once more.
    expect(moved.stdout).toContain('by hand')

    // The branch is where it was, but what is checked out is something else.
    git(join(home, 'work'), 'push', '--quiet', '--force', 'origin', 'main')
    commit({ 'a.txt': 'not what was measured' })
    expect(run(check.run, env).status).toBe(1)
  })

  it('pushes no tag when the branch cannot be pushed', () => {
    mkdirSync(join(home, 'work'))
    // The branch alone is refused: a push of tags would go through.
    standIn('git', 'if [ "$*" = push ]; then exit 1; fi')
    const pushed = run(step(releaseSteps, 'git push').run, { NEW_VERSION: 'v1.0.1', MAJOR: 'v1' })
    expect(pushed.status).not.toBe(0)
    expect(read('calls').match(/^push.*/gm)).toEqual(['push'])
  })

  it.each([
    ['true', false],
    ['', true],
  ])('measured for a release (%j), compares with the commit before: %s', (forRelease, before) => {
    mkdirSync(join(home, 'work'))
    standIn('node')
    const measure = step(speedSteps, 'test/lab/speed-check.mts')
    expect(run(measure.run, { FOR_RELEASE: forRelease }).status).toBe(0)
    expect(read('calls')).toContain('--release ')
    expect(read('calls')).toContain('--head dist/cli.js')
    expect(read('calls').includes('--base ')).toBe(before)
  })

  it('has no commit before to build or to take a core from', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: an expression of GitHub's
    expect(speed.jobs.speed.env.FOR_RELEASE).toBe('${{ inputs.for_release }}')
    expect(step(speedSteps, 'git worktree add').if).toContain("env.FOR_RELEASE != 'true'")
  })

  /** A release that is tagged, then a change to `native/` or not, then one more commit. */
  function released(nativeAfter: string): void {
    repository()
    commit({ 'native/lib.rs': 'released' })
    git(join(home, 'work'), 'tag', 'v1.0.0')
    commit({ 'native/lib.rs': nativeAfter })
    commit({ 'other.txt': 'so that there is a commit before' })
    write('temp/release/node_modules/inup/native/out/inup.test.node', 'core')
  }
  const cores = (forRelease = 'true') =>
    run(step(speedSteps, 'git diff --quiet').run, { FOR_RELEASE: forRelease, RELEASE: '1.0.0' })

  it('takes the core of the release while native/ is as released', () => {
    released('released')
    const chosen = cores()
    expect(chosen.status, chosen.stderr).toBe(0)
    expect(read('work/native/out/inup.test.node')).toBe('core')
    expect(read('output')).toBe('')
    expect(existsSync(join(home, 'temp', 'base'))).toBe(false)
  })

  it('still gives a pull request the core of the release for both its trees', () => {
    released('released')
    expect(cores('').status).toBe(0)
    expect(read('work/native/out/inup.test.node')).toBe('core')
    expect(read('temp/base/native/out/inup.test.node')).toBe('core')
  })

  it('has the core of a changed native/ built, from this commit alone', () => {
    released('changed')
    const chosen = cores()
    expect(chosen.status, chosen.stderr).toBe(0)
    const tree = git(join(home, 'work'), 'rev-parse', 'HEAD:native')
    expect(read('output')).toBe(`build=true\nbase=${tree}\nhead=${tree}\n`)

    standIn('node')
    const build = step(speedSteps, 'test/lab/speed-cores.mts')
    expect(run(build.run, { FOR_RELEASE: 'true' }).status).toBe(0)
    expect(run(build.run, {}).status).toBe(0)
    const temp = join(home, 'temp')
    expect(read('calls').trim().split('\n')).toEqual([
      `test/lab/speed-cores.mts ${temp}/cores . .`,
      `test/lab/speed-cores.mts ${temp}/cores ${temp}/base .`,
    ])
  })

  it('says what to do when the check stops it', () => {
    mkdirSync(join(home, 'work'))
    const last = step(speedSteps, 'failure()')
    expect(speedSteps.at(-1)).toBe(last)
    // Also when the job ran out of time, and never for a pull request.
    expect(last.if).toContain('cancelled()')
    expect(last.if).toContain("env.FOR_RELEASE == 'true'")
    const said = run(last.run, {})
    expect(said.status, said.stderr).toBe(0)
    for (const text of [said.stdout, read('summary')]) {
      expect(text).toContain('test/lab/accepted-slowdowns.json')
      expect(text).toContain('ignore_speed_check')
    }
    expect(said.stdout).toMatch(/^::error title=/)
  })
})

describe('the speed check of a release', () => {
  it('is not stopped by a run on main, nor stops one', () => {
    const group: string = speed.concurrency.group
    const of = (forRelease: boolean | undefined) =>
      evaluate(group, {
        inputs: { for_release: forRelease },
        github: { ref: 'refs/heads/main', run_id: 42 },
      })
    expect(of(true)).toBe(42)
    expect(of(undefined)).toBe('refs/heads/main')
  })
})

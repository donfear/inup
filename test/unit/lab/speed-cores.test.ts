import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const LAB = fileURLToPath(new URL('../../lab', import.meta.url))
const SCRIPT = join(LAB, 'speed-cores.mts')
const WORKFLOW = fileURLToPath(new URL('../../../.github/workflows/speed.yml', import.meta.url))

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inup-speed-cores-test-'))
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

// The stand-in for pnpm is a shell script. Git, Node and the shell take longer on a slow computer.
const shell = { timeout: 60_000, skip: process.platform === 'win32' }
describe('the native cores of the speed check', shell, () => {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: join(home, 'head'),
      env: {
        ...process.env,
        ...{ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        ...{ GIT_AUTHOR_NAME: 'lab', GIT_AUTHOR_EMAIL: 'lab@example.test' },
        ...{ GIT_COMMITTER_NAME: 'lab', GIT_COMMITTER_EMAIL: 'lab@example.test' },
      },
    })

  function commit(files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(home, 'head', path)), { recursive: true })
      writeFileSync(join(home, 'head', path), text)
    }
    git('add', '--all')
    git('commit', '--quiet', '--message', 'lab')
  }

  /** The repository as the job has it: this commit, and a second tree with the one before. */
  function trees(before: Record<string, string>, after: Record<string, string>): void {
    mkdirSync(join(home, 'head'))
    git('init', '--quiet')
    commit({ 'native/core/src/lib.rs': 'first', 'native/README.md': 'first', ...before })
    commit({ 'other.txt': 'so that there is a commit', ...after })
    git('worktree', 'add', '--quiet', join(home, 'base'), 'HEAD^1')
    // Takes the sources for the output, unless the target folder has one already: what cargo does
    // with sources that are older than its output.
    const pnpm = join(home, 'bin', 'pnpm')
    mkdirSync(dirname(pnpm))
    writeFileSync(
      pnpm,
      `#!/bin/sh
       target="\${CARGO_TARGET_DIR:-$PWD/native/target}"
       mkdir -p "$target" native/out
       [ -f "$target/core" ] || cp native/core/src/lib.rs "$target/core"
       cp "$target/core" native/out/inup.test.node
       echo "$PWD" >> "${join(home, 'builds')}"`
    )
    chmodSync(pnpm, 0o755)
  }

  const build = (env: Record<string, string> = {}, script = SCRIPT, before = 'base') =>
    spawnSync(
      process.execPath,
      [script, join(home, 'cores'), join(home, before), join(home, 'head')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}`,
          ...env,
        },
      }
    )

  const core = (tree: string) =>
    readFileSync(join(home, tree, 'native', 'out', 'inup.test.node'), 'utf8')
  const builds = () => readFileSync(join(home, 'builds'), 'utf8').trim().split('\n').length

  it('builds each tree from its own sources, whatever target folder is set', () => {
    trees({}, { 'native/core/src/lib.rs': 'second' })
    const run = build({ CARGO_TARGET_DIR: join(home, 'shared') })
    expect(run.status, run.stderr).toBe(0)
    expect([core('base'), core('head')]).toEqual(['first', 'second'])
  })

  it('builds a native/ tree once, and keeps its core', () => {
    trees({}, {})
    expect(build().status).toBe(0)
    expect([core('base'), core('head'), builds()]).toEqual(['first', 'first', 1])
    rmSync(join(home, 'head', 'native', 'out'), { recursive: true })
    expect(build().status).toBe(0)
    expect([core('head'), builds()]).toEqual(['first', 1])
  })

  // A release has no commit before: the job gives this tree twice.
  it('builds one tree once when it is given twice, and leaves it its core', () => {
    trees({}, {})
    const run = build({}, SCRIPT, 'head')
    expect(run.status, run.stderr).toBe(0)
    expect([core('head'), builds()]).toEqual(['first', 1])
  })

  it('says in the summary of the job why it could not build', () => {
    const summary = join(home, 'summary')
    const env = { ...process.env, GITHUB_STEP_SUMMARY: summary }
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env })
    expect(run.status).toBe(2)
    expect(readFileSync(summary, 'utf8')).toContain('NOT measured')
    expect(readFileSync(summary, 'utf8')).toContain('speed-cores.mts <')
  })

  it('ends with 2 and says how it is used, also through a linked folder', () => {
    const link = join(home, 'linked')
    symlinkSync(LAB, link, 'junction')
    for (const script of [SCRIPT, join(link, 'speed-cores.mts')]) {
      const run = spawnSync(process.execPath, [script], { encoding: 'utf8' })
      expect(run.status).toBe(2)
      expect(run.stderr).toContain('speed-cores.mts <')
    }
  })
})

describe('the speed workflow', () => {
  const steps: { with?: { key?: string; path?: string }; run?: string }[] = parse(
    readFileSync(WORKFLOW, 'utf8')
  ).jobs.speed.steps

  it('keeps one cache entry for each native/ tree, whichever commit has it', () => {
    const cached = steps.filter((step) => step.with?.key?.startsWith('speed-core-'))
    const alike = cached.map((step) =>
      JSON.stringify([step.with?.key, step.with?.path]).replace(/outputs\.(base|head)\b/g, 'tree')
    )
    expect(cached).toHaveLength(2)
    expect(new Set(alike).size).toBe(1)
  })

  it('leaves the building to speed-cores.mts', () => {
    const scripts = steps.map((step) => step.run ?? '').join('\n')
    expect(scripts).toContain('test/lab/speed-cores.mts')
    expect(scripts).not.toContain('CARGO_TARGET_DIR')
    expect(scripts).not.toContain('native:build')
  })
})

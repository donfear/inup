import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/**
 * Any job that runs on main can save to the Actions cache, and what comes out of it is neither
 * signed nor checked. So a job that has a secret, can write, or builds what gets published restores
 * nothing from it.
 */
type Values = Record<string, unknown>
interface Step {
  uses?: string
  if?: string
  with?: Values
}
interface Job {
  uses?: string
  with?: Values
  permissions?: unknown
  steps?: Step[]
}
interface Workflow {
  permissions?: unknown
  on?: { workflow_call?: { inputs?: Record<string, { default?: unknown }> } }
  jobs: Record<string, Job>
}

const root = join(__dirname, '../../..')
const yaml = (path: string) => parse(readFileSync(join(root, path), 'utf8'))
const workflows: Record<string, Workflow> = Object.fromEntries(
  readdirSync(join(root, '.github/workflows')).map((name) => [
    name,
    yaml(`.github/workflows/${name}`),
  ])
)

/** A value of a step, which may be a `${{ }}` of the inputs of the workflow. */
function value(given: unknown, inputs: Values): unknown {
  const expression = /^\$\{\{(.*)\}\}$/.exec(String(given))?.[1]
  return expression ? new Function('inputs', `return ${expression}`)(inputs) : given
}

/** Actions that don't touch the Actions cache, and how the others are told not to. */
const RESTORES: Record<string, (given: (name: string) => unknown) => boolean> = {
  'actions/checkout': () => false,
  'actions/download-artifact': () => false,
  'actions/upload-artifact': () => false,
  'dtolnay/rust-toolchain': () => false,
  'peter-evans/create-pull-request': () => false,
  // Caches on its own for npm only, see the test of `packageManager` below.
  'actions/setup-node': (given) => Boolean(given('cache')),
  'pnpm/action-setup': (given) => Boolean(given('cache')),
  // These two cache unless told not to.
  'mlugg/setup-zig': (given) => given('use-cache') !== false,
  'Swatinem/rust-cache': () => true,
}

/** The actions of these steps that could bring something from the cache. */
function restoring(steps: Step[], inputs: Values): string[] {
  return steps.flatMap((step) => {
    if (!step.uses || (step.if === 'inputs.cache' && !inputs.cache)) return []
    if (step.uses === './') return restoring(yaml('action.yml').runs.steps, {})
    const action = step.uses.split('@')[0]
    const given = (name: string) => value(step.with?.[name], inputs)
    // An action that is not listed has to be looked at first.
    return (RESTORES[action]?.(given) ?? true) ? [step.uses] : []
  })
}

const trusted = Object.entries(workflows).flatMap(([file, workflow]) =>
  Object.entries(workflow.jobs)
    .filter(([, job]) => {
      const allowed = job.permissions ?? workflow.permissions ?? {}
      return (
        /write/.test(JSON.stringify(allowed)) || /\bsecrets\.|"inherit"/.test(JSON.stringify(job))
      )
    })
    .map(([name, job]) => ({ file, name, job }))
)

describe('a job with a secret or a token that can write', () => {
  it('is one of these', () => {
    expect(trusted.map((one) => `${one.file} ${one.name}`).sort()).toEqual([
      'benchmark.yml report',
      'corepack-pnpm-update.yml update',
      'demo.yml record-demo',
      'inup-self.yml upgrade',
      'publish.yml publish',
      'release.yml release',
      'restart-jobs.yml restart',
    ])
  })

  it.each(trusted)('restores nothing from the Actions cache: $file $name', ({ job }) => {
    expect(restoring(job.steps ?? [], {})).toEqual([])
  })

  it('gets no cache by itself from setup-node, which does that for npm', () => {
    const manifest = yaml('package.json')
    expect(manifest.packageManager).toMatch(/^pnpm@/)
    expect(manifest).not.toHaveProperty('devEngines')
  })
})

describe('the native cores that get published', () => {
  const native = workflows['publish.yml'].jobs.native
  const called = workflows['native-build.yml']
  const defaults = Object.fromEntries(
    Object.entries(called.on?.workflow_call?.inputs ?? {}).map(([key, one]) => [key, one.default])
  )

  it('are built without the Actions cache', () => {
    expect(native.uses).toBe('./.github/workflows/native-build.yml')
    for (const job of Object.values(called.jobs)) {
      expect(restoring(job.steps ?? [], { ...defaults, ...native.with })).toEqual([])
    }
  })

  // Pull requests and main publish nothing, and would build Rust from nothing every time.
  it('are still built with it everywhere else', () => {
    expect(workflows['native.yml'].jobs.native.with).toBeUndefined()
    const steps = Object.values(called.jobs).flatMap((job) => job.steps ?? [])
    const all = restoring(steps, defaults)
    for (const action of ['actions/setup-node', 'Swatinem/rust-cache', 'mlugg/setup-zig']) {
      expect(all.some((used) => used.startsWith(`${action}@`))).toBe(true)
    }
  })
})

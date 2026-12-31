import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/**
 * Any job that runs on main can save to the Actions cache, and what comes out of it is neither
 * signed nor checked. So a job that has a secret, can write, or builds what gets published gets no
 * access to it. `cache-mode: none` is enforced by GitHub, also for actions that cache unasked.
 */
interface Job {
  uses?: string
  permissions?: unknown
  'cache-mode'?: string
  steps?: { run?: string }[]
}
interface Workflow {
  permissions?: unknown
  'cache-mode'?: string
  jobs: Record<string, Job>
}

const directory = join(__dirname, '../../../.github/workflows')
const workflows: Record<string, Workflow> = Object.fromEntries(
  readdirSync(directory).map((name) => [name, parse(readFileSync(join(directory, name), 'utf8'))])
)

/** Whether a job holds a secret, or a token that can write. */
function trusted({ jobs: _, ...shared }: Workflow, job: Job): boolean {
  const allowed = job.permissions ?? shared.permissions
  return (
    // Without `permissions` the token is what the repository's settings say.
    allowed === undefined ||
    /write/.test(JSON.stringify(allowed)) ||
    // Every way to reach a secret has the word in it, and so has passing them on.
    /\bsecrets\b/.test(JSON.stringify([shared, job]))
  )
}

const jobs = Object.entries(workflows).flatMap(([file, workflow]) =>
  Object.entries(workflow.jobs)
    .filter(([, job]) => trusted(workflow, job))
    .map(([name, job]) => ({ file, name, job }))
)

describe('a job with a secret or a token that can write', () => {
  const read = { contents: 'read' }
  const run = (text: string) => ({ permissions: read, steps: [{ run: text }] })

  it.each<[string, Partial<Workflow>, Record<string, unknown>]>([
    ['a secret by its name', {}, run('secrets.TOKEN')],
    ['a secret by an index', {}, run("secrets['TOKEN']")],
    ['all secrets at once', {}, run('toJSON(secrets)')],
    ['a secret in the env of the workflow', { env: { T: 'secrets.T' } } as object, run('x')],
    ['secrets passed on', {}, { uses: './a.yml', permissions: read, secrets: 'inherit' }],
    ['some secrets passed on', {}, { uses: './a.yml', permissions: read, secrets: { a: 'b' } }],
    ['a token that can write', {}, { permissions: { 'id-token': 'write' } }],
    ['every permission', { permissions: 'write-all' }, {}],
    ['no word on permissions', {}, {}],
  ])('is found by %s', (_, workflow, job) => {
    expect(trusted({ jobs: {}, ...workflow }, job)).toBe(true)
  })

  it('is not one that only reads', () => {
    expect(trusted({ jobs: {}, permissions: read }, { uses: './a.yml' })).toBe(false)
  })

  it('is one of these', () => {
    expect(jobs.map((one) => `${one.file} ${one.name}`).sort()).toEqual([
      'benchmark.yml report',
      'corepack-pnpm-update.yml update',
      'demo.yml record-demo',
      'inup-self.yml upgrade',
      'publish.yml publish',
      'release.yml release',
      'restart-jobs.yml restart',
    ])
  })

  it.each(jobs)('has no access to the Actions cache: $file $name', ({ job }) => {
    expect(job['cache-mode']).toBe('none')
  })
})

describe('the native cores that get published', () => {
  const native = workflows['publish.yml'].jobs.native
  const called = workflows['native-build.yml']

  it('are built without the Actions cache', () => {
    expect(native.uses).toBe('./.github/workflows/native-build.yml')
    expect(native['cache-mode']).toBe('none')
  })

  // A called workflow that asks for more than its caller allows stops the run before it starts.
  it('are built by a workflow that asks for no access of its own', () => {
    expect(called).not.toHaveProperty('cache-mode')
    for (const job of Object.values(called.jobs)) expect(job).not.toHaveProperty('cache-mode')
  })

  // `pnpm build` refuses a package.json that the lockfile does not match, and without the packages in
  // it inup would be published without its native cores.
  it('become dependencies of inup after its last build, and are checked before it is published', () => {
    const commands = (workflows['publish.yml'].jobs.publish.steps ?? [])
      .flatMap(({ run }) => run?.split('\n') ?? [])
      .map((command) => /^(pnpm build|pnpm publish|node .* --\S+)/.exec(command)?.[1])
      .filter(Boolean)
    expect(commands.slice(-4)).toEqual([
      'pnpm build',
      'node scripts/publish-native.mjs --declare',
      'node scripts/publish-native.mjs --check-pins',
      'pnpm publish',
    ])
  })

  // Pull requests and main publish nothing, and would build Rust from nothing every time.
  it('are still built with the cache everywhere else', () => {
    expect(workflows['native.yml']).not.toHaveProperty('cache-mode')
    expect(workflows['native.yml'].jobs.native).not.toHaveProperty('cache-mode')
  })
})

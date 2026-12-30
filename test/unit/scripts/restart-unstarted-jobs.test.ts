import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { decide, gitHub, overLimit, watch } from '../../../scripts/restart-unstarted-jobs.mjs'

const NO_MACHINE = 'The job was not acquired by Runner of type hosted even after multiple attempts'
const run = (more = {}) => ({
  id: 7,
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 1,
  event: 'push',
  workflow_id: 3,
  head_branch: 'main',
  head_sha: 'abc',
  head_repository: { owner: { login: 'someone' } },
  ...more,
})
const passed = { id: 1, conclusion: 'success', steps: [{}] }
const skipped = { id: 2, conclusion: 'skipped', steps: [] }
const dropped = { id: 3, conclusion: 'cancelled', steps: [], notes: [NO_MACHINE] }

// A job over its `timeout-minutes`, as GitHub's API shows it: `cancelled`, not `timed_out`. When
// the runner no longer answers, the step that hung keeps `in_progress` and has no end.
const JOB_LIMIT = 'The job has exceeded the maximum execution time of 30m0s'
const STEP_LIMIT = "The action 'Run tests' has timed out after 25 minutes."
const CANCELED = 'The operation was canceled.'
const BY_HAND = 'The run was canceled by @someone.'
const hung = {
  id: 5,
  run_id: 7,
  run_attempt: 1,
  name: 'Test (macos-26-intel, Node 24)',
  labels: ['macos-26-intel'],
  conclusion: 'cancelled',
  started_at: '2026-12-30T12:18:16Z',
  completed_at: '2026-12-30T12:53:16Z',
  steps: [
    { name: 'Set up job', status: 'completed', conclusion: 'success' },
    {
      name: 'Run tests',
      status: 'in_progress',
      conclusion: null,
      started_at: '2026-12-30T12:19:03Z',
      completed_at: null,
    },
    { name: 'Setup Bun', status: 'pending', conclusion: null, started_at: null },
  ],
  notes: [JOB_LIMIT],
}
// The runner ends a step over its own limit itself, and the job fails.
const slowStep = {
  ...hung,
  conclusion: 'failure',
  steps: [
    {
      name: 'Run tests',
      status: 'completed',
      conclusion: 'failure',
      started_at: '2026-12-30T12:19:03Z',
      completed_at: '2026-12-30T12:44:05Z',
    },
  ],
  notes: [STEP_LIMIT],
}

describe('decide', () => {
  it('restarts a run whose only problem is a job that no machine took', () => {
    expect(decide(run(), [passed, skipped, dropped], true)).toEqual({ restart: true })
  })

  it.each([
    ['it passed', run({ conclusion: 'success' }), [passed], true, 'success'],
    ['somebody cancelled it', run({ conclusion: 'cancelled' }), [dropped], true, 'cancelled'],
    [
      'a job really failed',
      run(),
      [dropped, { id: 4, conclusion: 'failure', steps: [{}] }],
      true,
      'failed',
    ],
    ['a job was stopped at work', run(), [{ ...dropped, steps: [{}] }], true, 'failed'],
    [
      'a job was cancelled by hand while it waited',
      run(),
      [dropped, { ...dropped, notes: ['The run was canceled by @someone.'] }],
      true,
      'failed',
    ],
    ['it has no job at all', run(), [], true, 'failed'],
    ['newer code replaced it', run(), [dropped], false, 'newer'],
  ])('leaves a run alone when %s', (_, state, jobs, current, why) => {
    const decision = decide(state, jobs, current)
    expect(decision.restart).toBe(false)
    expect(decision.why).toContain(why)
  })
})

describe('a job on macOS that ran into its limit', () => {
  const cancelled = run({ conclusion: 'cancelled' })

  it.each([
    ['the job, on a runner that stopped answering', cancelled, hung],
    ['the job, on a runner that answered', cancelled, { ...hung, notes: [JOB_LIMIT, CANCELED] }],
    ['the job, said to have timed out', run(), { ...hung, conclusion: 'timed_out' }],
    ['one step', run(), slowStep],
    ['a step and then the job', cancelled, { ...hung, notes: [STEP_LIMIT, JOB_LIMIT, CANCELED] }],
  ])('is restarted: %s', (_, state, job) => {
    expect(decide(state, [passed, skipped, job], true)).toEqual({ restart: true })
  })

  it('is restarted together with a job that no machine took', () => {
    expect(decide(cancelled, [hung, dropped], true)).toEqual({ restart: true })
  })

  it.each([
    ['it ran out of time before', cancelled, [hung], true, true, 'before'],
    ['newer code replaced it', cancelled, [hung], false, false, 'newer'],
    [
      'it failed on a test too',
      run(),
      [{ ...slowStep, notes: [STEP_LIMIT, 'Process completed with exit code 1.'] }],
      true,
      false,
      'failed',
    ],
    [
      'somebody cancelled it by hand',
      cancelled,
      [{ ...hung, notes: [BY_HAND, CANCELED] }],
      true,
      false,
      'cancelled',
    ],
    [
      'somebody cancelled it when it was already over its limit',
      cancelled,
      [{ ...hung, notes: [JOB_LIMIT, BY_HAND, CANCELED] }],
      true,
      false,
      'cancelled',
    ],
    [
      'somebody cancelled another job by hand',
      cancelled,
      [hung, { ...dropped, notes: [BY_HAND] }],
      true,
      false,
      'cancelled',
    ],
    [
      'newer code cancelled it',
      cancelled,
      [{ ...hung, notes: ['Canceling since a higher priority waiting request for CI exists'] }],
      true,
      false,
      'cancelled',
    ],
    [
      'another job failed on a test',
      run(),
      [hung, { ...passed, conclusion: 'failure' }],
      true,
      false,
      'failed',
    ],
    [
      'it is not on macOS',
      cancelled,
      [{ ...hung, labels: ['ubuntu-latest'] }],
      true,
      false,
      'cancelled',
    ],
  ])('is left alone when %s', (_, state, jobs, current, before, why) => {
    const decision = decide(state, jobs, current, before)
    expect(decision.restart).toBe(false)
    expect(decision.why).toContain(why)
  })

  it('is not taken for one when a test only talks about a time limit', () => {
    const note = 'Error: the request has timed out after 2 minutes.'
    expect(overLimit({ ...slowStep, notes: [note] })).toBeUndefined()
    expect(overLimit({ ...slowStep, notes: undefined })).toBeUndefined()
    expect(overLimit({ ...slowStep, notes: [CANCELED] })).toBeUndefined()
  })
})

describe('watch', () => {
  /** GitHub, answering with the given states of the run one after the other. */
  const answers = (states: object[], jobs: object[] = [dropped], current = true) => ({
    run: vi.fn(async () => {
      const next = states.length > 1 ? states.shift() : states[0]
      if (next instanceof Error) throw next
      return next
    }),
    jobs: vi.fn(async () => jobs),
    isCurrent: vi.fn(async () => current),
    restart: vi.fn(async () => {}),
    ranOutBefore: vi.fn(async (state: { run_attempt: number }) => state.run_attempt > 1),
  })
  const options = () => ({
    sleep: vi.fn(async () => {}),
    log: vi.fn(),
    summary: vi.fn(),
    restarts: 20,
  })

  it('restarts a job over its limit once, and says which, where and how long', async () => {
    const states = [
      run({ conclusion: 'cancelled' }),
      run({ conclusion: 'cancelled', run_attempt: 2 }),
    ]
    const api = answers(states, [passed, hung])
    const settings = options()
    expect(await watch(api, 7, settings)).toContain('before')
    expect(api.restart).toHaveBeenCalledTimes(1)
    const written = settings.summary.mock.calls.flat()
    expect(written).toHaveLength(2)
    for (const part of [hung.name, 'step "Run tests" ran 34 min', JOB_LIMIT, 'Restarted']) {
      expect(written[0]).toContain(part)
    }
    expect(written[1]).toContain('Not restarted')
  })

  it('names the step that ran into its own limit', async () => {
    const api = answers([run(), run({ conclusion: 'success', run_attempt: 2 })], [slowStep])
    const settings = options()
    await watch(api, 7, settings)
    expect(settings.summary.mock.calls[0][0]).toContain('step "Run tests" ran 25 min')
  })

  it('names a job that ran out of time between two steps', async () => {
    const between = { ...hung, steps: [hung.steps[0]] }
    const api = answers([run(), run({ conclusion: 'success', run_attempt: 2 })], [between])
    const settings = options()
    await watch(api, 7, settings)
    expect(settings.summary.mock.calls[0][0]).toContain(`${hung.name}: ${JOB_LIMIT}`)
  })

  const slow = () => [run({ conclusion: 'cancelled' })]
  const refused = () => Promise.reject(new Error('403 for POST actions/runs/7/rerun-failed-jobs'))

  it('says that it restarted only once GitHub has taken it', async () => {
    const api = answers([...slow(), run({ conclusion: 'success', run_attempt: 2 })], [hung])
    const settings = options()
    const writtenBefore: number[] = []
    api.restart.mockImplementationOnce(refused).mockImplementationOnce(async () => {
      writtenBefore.push(settings.summary.mock.calls.length)
    })
    api.run.mockImplementationOnce(async () => slow()[0])
    api.run.mockImplementationOnce(async () => slow()[0])
    await watch(api, 7, settings)
    expect(writtenBefore).toEqual([0])
    expect(settings.summary.mock.calls).toHaveLength(1)
    expect(settings.summary.mock.calls[0][0]).toMatch(/ Restarted\.$/)
  })

  it('says that nothing was restarted when GitHub keeps refusing', async () => {
    const api = answers(slow(), [hung])
    api.restart.mockImplementation(refused)
    const settings = options()
    await expect(watch(api, 7, settings)).rejects.toThrow('403')
    expect(settings.summary.mock.calls).toHaveLength(1)
    expect(settings.summary.mock.calls[0][0]).toContain('step "Run tests"')
    expect(settings.summary.mock.calls[0][0]).toContain('Not restarted: 403 for POST')
  })

  it('notices a restart that GitHub took without answering', async () => {
    const states = [...slow(), run({ status: 'queued', conclusion: null, run_attempt: 2 })]
    const api = answers([...states, run({ conclusion: 'success', run_attempt: 2 })], [hung])
    api.restart.mockImplementation(refused)
    const settings = options()
    await watch(api, 7, settings)
    expect(settings.summary.mock.calls).toHaveLength(1)
    expect(settings.summary.mock.calls[0][0]).toMatch(/ Restarted\.$/)
  })

  it('says when a job over its limit is left after too many restarts', async () => {
    const settings = { ...options(), restarts: 0 }
    await watch(answers(slow(), [hung]), 7, settings)
    expect(settings.summary.mock.calls[0][0]).toContain('Not restarted: already restarted 0 times')
  })

  // A fork names its jobs and steps and writes annotations, and this job has a token that writes.
  it.each([
    ['a command of its own line', 'x\n::add-mask::made-up'],
    ['a command after a carriage return', 'x\r::stop-commands::made-up'],
    ['a command at the start', '::error::made-up'],
    ['colons that would still be two', 'x:::::y'],
    ['a command of the older form', 'x ##[add-mask]made-up'],
    ['the older form, doubled', 'x ###[group]made-up'],
    ['a line separator', 'x\u2028::warning::made-up'],
    ['colours and other control characters', 'x\u001b[31m\u0000\u202e made-up'],
    [
      'a link, a picture and HTML',
      '[a](https://made-up.example) ![b](c) <img src=d> www.e.example',
    ],
    ['the end of the code around it', '` <a href=f>g</a> `'],
  ])('writes nothing from GitHub that could act: %s', async (_, text) => {
    const hostile = {
      ...slowStep,
      name: text,
      steps: [{ ...slowStep.steps[0], name: text }],
      notes: [`The action 'x' has timed out after 1 ${text}`],
    }
    for (const job of [hostile, { ...hostile, steps: [] }]) {
      const api = answers([run(), run({ conclusion: 'success', run_attempt: 2 })], [job])
      const settings = options()
      await watch(api, 7, settings)
      const line: string = settings.summary.mock.calls[0][0]
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|::|##\[/u)
      // Markdown shows all of it as it is: no link, picture or HTML.
      expect(line).toMatch(/^- `[^`]+` Restarted\.$/)
    }
  })

  it('leaves what is ordinary in a line as it is', async () => {
    const api = answers([run(), run({ conclusion: 'success', run_attempt: 2 })], [slowStep])
    const settings = options()
    await watch(api, 7, settings)
    expect(settings.summary.mock.calls[0][0]).toBe(
      `- \`Test (macos-26-intel, Node 24): step "Run tests" ran 25 min. ${STEP_LIMIT}\` Restarted.`
    )
  })

  it('asks for earlier attempts only when a job ran out of time', async () => {
    const api = answers([run(), run({ conclusion: 'success', run_attempt: 2 })])
    const settings = options()
    await watch(api, 7, settings)
    expect(api.ranOutBefore).not.toHaveBeenCalled()
    expect(settings.summary).not.toHaveBeenCalled()
  })

  it('restarts until the run passes', async () => {
    const api = answers([
      run(),
      run({ status: 'queued', conclusion: null, run_attempt: 2 }),
      run({ run_attempt: 2 }),
      run({ conclusion: 'success', run_attempt: 3 }),
    ])
    expect(await watch(api, 7, options())).toContain('success')
    expect(api.restart).toHaveBeenCalledTimes(2)
  })

  it('waits for the new attempt instead of restarting the old one twice', async () => {
    const api = answers([run(), run(), run(), run({ conclusion: 'success', run_attempt: 2 })])
    await watch(api, 7, options())
    expect(api.restart).toHaveBeenCalledTimes(1)
  })

  it('stops after a number of restarts', async () => {
    let attempt = 0
    const api = { ...answers([run()]), run: vi.fn(async () => run({ run_attempt: ++attempt })) }
    expect(await watch(api, 7, { ...options(), restarts: 3 })).toContain('3 restarts')
    expect(api.restart).toHaveBeenCalledTimes(3)
  })

  it('does not restart a run that somebody cancelled meanwhile', async () => {
    const api = answers([run(), run({ conclusion: 'cancelled', run_attempt: 2 })])
    expect(await watch(api, 7, options())).toContain('cancelled')
    expect(api.restart).toHaveBeenCalledTimes(1)
  })

  it('asks again when GitHub does not answer', async () => {
    const api = answers([new Error('503'), run(), run({ conclusion: 'success', run_attempt: 2 })])
    const { log, ...rest } = options()
    expect(await watch(api, 7, { log, ...rest })).toContain('success')
    expect(log.mock.calls.flat().join('\n')).toContain('503')
  })

  it('fails when GitHub keeps not answering', async () => {
    const api = answers([new Error('401')])
    await expect(watch(api, 7, options())).rejects.toThrow('401')
    expect(api.run).toHaveBeenCalledTimes(10)
  })

  it('counts only the failures in a row', async () => {
    const down = () => Array.from({ length: 9 }, () => new Error('503'))
    const waiting = run({ status: 'queued', conclusion: null })
    const api = answers([...down(), waiting, ...down(), run({ conclusion: 'success' })])
    expect(await watch(api, 7, options())).toContain('success')
  })
})

describe('gitHub', () => {
  /** Answers each address with the JSON given for it, and writes down what was asked. */
  const web = (pages: Record<string, unknown>) => {
    const asked: string[] = []
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace('https://api.github.com/repos/o/r/', '')
      asked.push(`${init.method} ${path}`)
      expect(init.headers).toMatchObject({ authorization: 'Bearer made-up' })
      const page = pages[path]
      if (typeof page === 'number') return new Response('{}', { status: page })
      return page === undefined ? new Response('{}', { status: 404 }) : Response.json(page)
    })
    return { asked, api: gitHub({ repository: 'o/r', token: 'made-up', fetch }) }
  }

  it('reads why a job never started, and only asks that for such jobs', async () => {
    const { api, asked } = web({
      'actions/runs/7/jobs?per_page=100': {
        jobs: [passed, skipped, { ...dropped, notes: undefined }],
      },
      'check-runs/3/annotations': [{ message: NO_MACHINE }],
    })
    expect(await api.jobs(7)).toEqual([passed, skipped, dropped])
    expect(asked).toEqual(['GET actions/runs/7/jobs?per_page=100', 'GET check-runs/3/annotations'])
  })

  const annotation = (annotation_level: string, message: string) => ({ annotation_level, message })
  const onMac = { ...hung, notes: undefined }

  it('reads why a job on macOS failed, without the notices and warnings', async () => {
    const { api, asked } = web({
      'actions/runs/7/jobs?per_page=100': { jobs: [passed, onMac] },
      'check-runs/5/annotations': [
        annotation('failure', JOB_LIMIT),
        annotation('notice', 'Due to capacity constraints, jobs may wait longer.'),
        annotation('warning', 'Node.js 20 actions are deprecated.'),
      ],
    })
    expect(await api.jobs(7)).toEqual([passed, hung])
    expect(asked).toHaveLength(2)
  })

  const runs = 'actions/workflows/3/runs?head_sha=abc&per_page=100'
  const all = (id: number) => `actions/runs/${id}/jobs?per_page=100&filter=all`
  const limit = { 'check-runs/5/annotations': [annotation('failure', JOB_LIMIT)] }
  it.each([
    ['only this attempt ran out of time', [7], { 7: [onMac] }, false],
    ['the attempt before did', [7], { 7: [{ ...onMac, run_attempt: 0 }, onMac] }, true],
    ['another run of the commit did', [8, 7], { 8: [{ ...onMac, run_id: 8 }], 7: [] }, true],
    ['another run of the commit passed', [8, 7], { 8: [passed], 7: [onMac] }, false],
  ])('knows whether the commit ran out of time before: %s', async (_, ids, jobs, expected) => {
    const pages: Record<string, unknown> = {
      ...limit,
      [runs]: { workflow_runs: ids.map((id) => ({ id })) },
    }
    for (const [id, list] of Object.entries(jobs)) pages[all(Number(id))] = { jobs: list }
    expect(await web(pages).api.ranOutBefore(run())).toBe(expected)
  })

  it('reads every page of the attempts of a run', async () => {
    const full = Array.from({ length: 100 }, () => passed)
    const { api } = web({
      ...limit,
      [runs]: { workflow_runs: [{ id: 7 }] },
      [all(7)]: { jobs: full },
      [`${all(7)}&page=2`]: { jobs: [{ ...onMac, run_attempt: 0 }] },
    })
    expect(await api.ranOutBefore(run())).toBe(true)
  })

  it('restarts only the jobs that did not pass', async () => {
    const { api, asked } = web({ 'actions/runs/7/rerun-failed-jobs': {} })
    await api.restart(7)
    expect(asked).toEqual(['POST actions/runs/7/rerun-failed-jobs'])
  })

  const newest = 'actions/workflows/3/runs?event=push&per_page=1'
  it.each([
    [
      'main still is at its commit',
      run(),
      { 'commits/main': { sha: 'abc' }, [newest]: { workflow_runs: [{ id: 7 }] } },
      true,
    ],
    [
      'main has moved on',
      run(),
      { 'commits/main': { sha: 'def' }, [newest]: { workflow_runs: [{ id: 7 }] } },
      false,
    ],
    [
      'a newer release is on its way',
      run({ head_branch: 'v1.0.0' }),
      { 'commits/v1.0.0': { sha: 'abc' }, [newest]: { workflow_runs: [{ id: 8 }] } },
      false,
    ],
    [
      'the tag of the release is gone',
      run({ head_branch: 'v1.0.0' }),
      { [newest]: { workflow_runs: [{ id: 7 }] } },
      false,
    ],
    [
      'an open pull request has its commit',
      run({ event: 'pull_request', head_branch: 'fix/it' }),
      { 'pulls?state=open&head=someone%3Afix%2Fit': [{ head: { sha: 'abc' } }] },
      true,
    ],
    [
      'the pull request has a newer commit',
      run({ event: 'pull_request', head_branch: 'fix/it' }),
      { 'pulls?state=open&head=someone%3Afix%2Fit': [{ head: { sha: 'def' } }] },
      false,
    ],
    [
      'the pull request is merged or closed',
      run({ event: 'pull_request', head_branch: 'fix/it' }),
      { 'pulls?state=open&head=someone%3Afix%2Fit': [] },
      false,
    ],
    [
      'the fork of the pull request is gone',
      run({ event: 'pull_request', head_repository: null }),
      {},
      false,
    ],
  ])('knows whether a run still matters: %s', async (_, state, pages, expected) => {
    expect(await web(pages).api.isCurrent(state)).toBe(expected)
  })

  it('does not take an error of GitHub for a tag that is gone', async () => {
    await expect(web({ 'commits/main': 502, [newest]: 502 }).api.isCurrent(run())).rejects.toThrow(
      '502'
    )
  })
})

describe('the workflow', () => {
  it('restarts runs that failed, and runs that GitHub ended for their time', () => {
    const { jobs } = parse(
      readFileSync(join(__dirname, '../../../.github/workflows/restart-jobs.yml'), 'utf8')
    )
    expect(jobs.restart.if).toBe("github.event.workflow_run.conclusion != 'success'")
  })

  const workflow = (name: string) =>
    readFileSync(join(__dirname, '../../../.github/workflows', name), 'utf8')

  it('listens to the workflows by the names they have', () => {
    const listed = /workflows: \[(.+)\]/.exec(workflow('restart-jobs.yml'))?.[1].split(', ')
    const names = ['ci.yml', 'native.yml', 'publish.yml'].map(
      (file) => /^name: (.+)$/m.exec(workflow(file))?.[1]
    )
    expect(listed).toEqual(names)
  })
})

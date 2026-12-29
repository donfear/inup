import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { decide, gitHub, watch } from '../../../scripts/restart-unstarted-jobs.mjs'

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
  })
  const options = () => ({ sleep: vi.fn(async () => {}), log: vi.fn(), restarts: 20 })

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

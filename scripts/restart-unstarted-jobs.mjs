#!/usr/bin/env node
// Restarts the jobs of a workflow run that GitHub gave no machine, or whose Mac hung.
//
//   GITHUB_REPOSITORY=<owner/name> GITHUB_TOKEN=… node scripts/restart-unstarted-jobs.mjs <run id>
//
// When GitHub is short of Macs it drops a job that waited 15 minutes: "The job was not acquired by
// Runner of type hosted". No setting of ours makes it wait longer (timeout-minutes counts only the
// time a job runs), and one such job fails the whole run, a release included.
//
// A job on macOS that ran into its `timeout-minutes`, or a step of it into its own, is started
// again too, but only once for a commit: an endless loop of ours has to stay red.
//
// - Only while these are the run's only problems: a job that really failed is for a person.
// - Never a run that somebody cancelled.
// - Never a run that newer code replaced: restarting it would cancel the newer one, and an old
//   release would become `latest` again.
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const NO_MACHINE = /not acquired by Runner/i
/** What GitHub writes on a job over its limit, and the runner on a step over its own. */
const OVER_LIMIT =
  /^(The job.* has exceeded the maximum execution time|The action '.+' has timed out after \d)/
/** Comes with a limit, and with every other cancelling. */
const CANCELED = 'The operation was canceled.'
/** About 5 hours at 15 minutes each: a job may run for 6. */
const RESTARTS = 20
const PAUSE_MS = 60_000
/** Times in a row that GitHub may fail to answer. */
const PATIENCE = 10

/** The limit a job on macOS ran into, if nothing else is wrong with it. */
export function overLimit(job) {
  if (!job.labels?.some((label) => label.startsWith('macos'))) return undefined
  const errors = job.notes?.filter((note) => note !== CANCELED) ?? []
  return errors.every((note) => OVER_LIMIT.test(note)) ? errors[0] : undefined
}

/**
 * A fork's pull request chooses the names of jobs and steps and writes annotations, and this job
 * may write. So one line, no workflow command (`::` or `##[`), and no backtick: inside backticks
 * Markdown shows the rest as it is.
 */
const plain = (text) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}`]+/gu, ' ').replace(/:(?=:)|#(?=\[)/g, '$& ')

/** Which job, which step, how long. */
function describe(job) {
  const step = job.steps.find(
    (one) => one.started_at && !['success', 'skipped'].includes(one.conclusion),
  )
  if (!step) return `${job.name}: ${overLimit(job)}`
  const ran = Date.parse(step.completed_at ?? job.completed_at) - Date.parse(step.started_at)
  return `${job.name}: step "${step.name}" ran ${Math.round(ran / 60_000)} min. ${overLimit(job)}`
}

/**
 * What to do with a run that ended. `isCurrent`: its commit is still the one that matters.
 * `ranOutBefore`: a job of this commit ran into its limit before this attempt.
 */
export function decide(run, jobs, isCurrent, ranOutBefore = false) {
  const leave = (why) => ({ restart: false, why })
  // GitHub ends a run as `cancelled`, not as `failure`, when a job ran into its limit.
  if (!['failure', 'cancelled', 'timed_out'].includes(run.conclusion)) {
    return leave(`it ended as ${run.conclusion}`)
  }
  const bad = jobs.filter((job) => !['success', 'skipped', 'neutral'].includes(job.conclusion))
  const dropped = bad.filter(
    (job) => job.steps.length === 0 && job.notes?.some((note) => NO_MACHINE.test(note)),
  )
  const slow = bad.filter(overLimit)
  const explained = bad.length > 0 && dropped.length + slow.length === bad.length
  if (run.conclusion === 'cancelled' && !(explained && slow.length > 0)) {
    return leave('it ended as cancelled')
  }
  if (!explained) return leave('a job really failed')
  if (slow.length > 0 && ranOutBefore) return leave('a job of this commit ran out of time before')
  if (!isCurrent) return leave('there is newer code, or nothing left that needs it')
  return { restart: true }
}

/** Restarts the run until it passes or needs a person. Returns why it stopped. */
export async function watch(api, id, { sleep, log, summary, restarts = RESTARTS }) {
  let restarted = 0
  let lastAttempt = 0
  let unanswered = 0
  // Jobs over their limit, and the attempt they are of, until it is written what became of them.
  let pending
  const written = (outcome) => {
    for (const job of pending?.jobs ?? []) summary(`- \`${plain(describe(job))}\` ${outcome}`)
    pending = undefined
  }
  for (;;) {
    try {
      const run = await api.run(id)
      // GitHub may have taken a restart without its answer arriving.
      if (run.run_attempt > pending?.attempt) written('Restarted.')
      // Right after a restart GitHub may still show the attempt before it.
      if (run.status === 'completed' && run.run_attempt > lastAttempt) {
        const failed = run.conclusion !== 'success'
        const jobs = failed ? await api.jobs(id) : []
        const slow = jobs.filter(overLimit)
        const decision = decide(
          run,
          jobs,
          failed && (await api.isCurrent(run)),
          slow.length > 0 && (await api.ranOutBefore(run)),
        )
        pending = { attempt: run.run_attempt, jobs: slow }
        if (!decision.restart) {
          const outcome = `Not restarted: ${decision.why}.`
          written(outcome)
          return outcome
        }
        if (restarted === restarts) {
          written(`Not restarted: already restarted ${restarts} times.`)
          return `Still no machine after ${restarts} restarts.`
        }
        await api.restart(id)
        written('Restarted.')
        lastAttempt = run.run_attempt
        restarted++
        log(`${slow.length > 0 ? 'A Mac hung' : 'GitHub had no machine'}. Restart ${restarted} of at most ${restarts}.`)
      }
      unanswered = 0
    } catch (error) {
      if (++unanswered >= PATIENCE) {
        written(`Not restarted: ${plain(error.message)}.`)
        throw error
      }
      log(`GitHub did not answer (${plain(error.message)}), asking again.`)
    }
    await sleep(PAUSE_MS)
  }
}

export function gitHub({ repository, token, fetch = globalThis.fetch }) {
  const request = async (method, path) => {
    const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      throw Object.assign(new Error(`${response.status} for ${method} ${path}`), {
        status: response.status,
      })
    }
    return response
  }
  const read = async (path) => (await request('GET', path)).json()

  const api = {
    run: (id) => read(`actions/runs/${id}`),
    restart: (id) => request('POST', `actions/runs/${id}/rerun-failed-jobs`),

    /** The jobs of the latest attempt, or with `all` those of every attempt. */
    async jobs(id, filter) {
      const path = `actions/runs/${id}/jobs?per_page=100${filter ? `&filter=${filter}` : ''}`
      const jobs = []
      for (let page = 1; jobs.length === (page - 1) * 100; page++) {
        jobs.push(...(await read(page > 1 ? `${path}&page=${page}` : path)).jobs)
      }
      return Promise.all(
        jobs.map(async (job) => {
          const unstarted = job.conclusion === 'cancelled' && job.steps.length === 0
          const onMac = job.labels?.some((label) => label.startsWith('macos'))
          if (!unstarted && (!onMac || ['success', 'skipped'].includes(job.conclusion))) return job
          const notes = await read(`check-runs/${job.id}/annotations`)
          const errors = notes.filter((n) => !['notice', 'warning'].includes(n.annotation_level))
          return { ...job, notes: errors.map((note) => note.message) }
        }),
      )
    },

    /** Whether a job of this commit ran into its limit in an earlier attempt, or another run. */
    async ranOutBefore(run) {
      const { workflow_runs: runs } = await read(
        `actions/workflows/${run.workflow_id}/runs?head_sha=${run.head_sha}&per_page=100`,
      )
      for (const { id } of runs) {
        const jobs = await api.jobs(id, 'all')
        const thisAttempt = (job) => id === run.id && job.run_attempt === run.run_attempt
        if (jobs.some((job) => overLimit(job) && !thisAttempt(job))) return true
      }
      return false
    },

    async isCurrent(run) {
      const { event, head_branch: ref, head_sha: sha, head_repository: from } = run
      if (event === 'pull_request') {
        if (!from) return false
        const head = encodeURIComponent(`${from.owner.login}:${ref}`)
        const open = await read(`pulls?state=open&head=${head}`)
        return open.some((pull) => pull.head.sha === sha)
      }
      // A push to a branch, or the tag of a release.
      const commit = await read(`commits/${encodeURIComponent(ref)}`).catch((error) => {
        if (error.status === 404 || error.status === 422) return null
        throw error
      })
      if (commit?.sha !== sha) return false
      const newest = await read(`actions/workflows/${run.workflow_id}/runs?event=${event}&per_page=1`)
      return newest.workflow_runs[0]?.id === run.id
    },
  }
  return api
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = process.env
  const id = process.argv[2]
  if (!/^\d+$/.test(id ?? '') || !repository || !token) {
    console.error(
      'Usage: GITHUB_REPOSITORY=<owner/name> GITHUB_TOKEN=… node scripts/restart-unstarted-jobs.mjs <run id>',
    )
    process.exit(1)
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const summary = (line) => {
    console.log(line)
    const file = process.env.GITHUB_STEP_SUMMARY
    if (file) appendFileSync(file, `${line}\n`)
  }
  const api = gitHub({ repository, token })
  console.log(await watch(api, id, { sleep, log: console.log, summary }))
}

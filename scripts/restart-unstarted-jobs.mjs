#!/usr/bin/env node
// Restarts the jobs of a workflow run that GitHub gave no machine.
//
//   GITHUB_REPOSITORY=<owner/name> GITHUB_TOKEN=… node scripts/restart-unstarted-jobs.mjs <run id>
//
// When GitHub is short of Macs it drops a job that waited 15 minutes: "The job was not acquired by
// Runner of type hosted". No setting of ours makes it wait longer (timeout-minutes counts only the
// time a job runs), and one such job fails the whole run, a release included.
//
// - Only while that is the run's only problem: a job that really failed is for a person to look at.
// - Never a run that somebody cancelled.
// - Never a run that newer code replaced: restarting it would cancel the newer one, and an old
//   release would become `latest` again.
import { pathToFileURL } from 'node:url'

const NO_MACHINE = /not acquired by Runner/i
/** About 5 hours at 15 minutes each: a job may run for 6. */
const RESTARTS = 20
const PAUSE_MS = 60_000
/** Times in a row that GitHub may fail to answer. */
const PATIENCE = 10

/** What to do with a run that ended. `isCurrent`: its commit is still the one that matters. */
export function decide(run, jobs, isCurrent) {
  const leave = (why) => ({ restart: false, why })
  if (run.conclusion !== 'failure') return leave(`it ended as ${run.conclusion}`)
  const bad = jobs.filter((job) => !['success', 'skipped', 'neutral'].includes(job.conclusion))
  const dropped = bad.filter(
    (job) => job.steps.length === 0 && job.notes?.some((note) => NO_MACHINE.test(note)),
  )
  if (dropped.length === 0 || dropped.length < bad.length) return leave('a job really failed')
  if (!isCurrent) return leave('there is newer code, or nothing left that needs it')
  return { restart: true }
}

/** Restarts the run until it passes or needs a person. Returns why it stopped. */
export async function watch(api, id, { sleep, log, restarts = RESTARTS }) {
  let restarted = 0
  let lastAttempt = 0
  let unanswered = 0
  for (;;) {
    try {
      const run = await api.run(id)
      // Right after a restart GitHub may still show the attempt before it.
      if (run.status === 'completed' && run.run_attempt > lastAttempt) {
        const failed = run.conclusion === 'failure'
        const jobs = failed ? await api.jobs(id) : []
        const decision = decide(run, jobs, failed && (await api.isCurrent(run)))
        if (!decision.restart) return `Not restarted: ${decision.why}.`
        if (restarted === restarts) return `Still no machine after ${restarts} restarts.`
        await api.restart(id)
        lastAttempt = run.run_attempt
        restarted++
        log(`GitHub had no machine. Restart ${restarted} of at most ${restarts}.`)
      }
      unanswered = 0
    } catch (error) {
      if (++unanswered >= PATIENCE) throw error
      log(`GitHub did not answer (${error.message}), asking again.`)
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

  return {
    run: (id) => read(`actions/runs/${id}`),
    restart: (id) => request('POST', `actions/runs/${id}/rerun-failed-jobs`),

    async jobs(id) {
      const { jobs } = await read(`actions/runs/${id}/jobs?per_page=100`)
      return Promise.all(
        jobs.map(async (job) => {
          if (job.conclusion !== 'cancelled' || job.steps.length > 0) return job
          const notes = await read(`check-runs/${job.id}/annotations`)
          return { ...job, notes: notes.map((note) => note.message) }
        }),
      )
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
  console.log(await watch(gitHub({ repository, token }), id, { sleep, log: console.log }))
}

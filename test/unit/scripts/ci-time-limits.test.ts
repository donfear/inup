import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/** A runner that hangs would otherwise hold its job for GitHub's six hours. */
const { jobs } = parse(readFileSync(join(__dirname, '../../../.github/workflows/ci.yml'), 'utf8'))

interface Step {
  name?: string
  uses?: string
  'timeout-minutes'?: number | string
}

/** The limit on one system: a number, or `${{ startsWith(matrix.os, 'macos') && A || B }}`. */
function minutes(limit: unknown, os: string): number {
  const pair = /^\$\{\{ startsWith\(matrix\.os, 'macos'\) && (\d+) \|\| (\d+) \}\}$/.exec(
    String(limit)
  )
  return Number(pair ? pair[os.startsWith('macos') ? 1 : 2] : limit)
}

// The slowest good one of each on 2026-12-30, in seconds.
const SLOWEST = {
  macos: {
    job: 796,
    'Setup Node.js': 50,
    'Install dependencies': 11,
    'Run tests': 665,
    'Upgrade with real package managers': 73,
  },
  windows: {
    job: 322,
    'Setup Node.js': 22,
    'Install dependencies': 13,
    'Run tests': 197,
    'Upgrade with real package managers': 52,
  },
  ubuntu: {
    job: 330,
    'Setup Node.js': 11,
    'Install dependencies': 2,
    'Run tests': 181,
    'Run tests with coverage': 215,
    'Upgrade with real package managers': 19,
  },
}

describe.each(Object.entries(SLOWEST))('the time limits of CI on %s', (system, slowest) => {
  it.each(Object.entries(slowest))('%s: at least twice the slowest good one', (name, seconds) => {
    const found =
      name === 'job' ? [jobs.test] : jobs.test.steps.filter((s: Step) => s.name === name)
    expect(found).toHaveLength(1)
    const limit = minutes(found[0]['timeout-minutes'], system)
    expect(limit * 60).toBeGreaterThanOrEqual(seconds * 2)
    // Far above that it would only keep a hung machine for longer.
    expect(limit).toBeLessThanOrEqual(30)
  })
})

it('gives every job of CI a time limit', () => {
  for (const job of Object.values<Record<string, unknown>>(jobs)) {
    expect(job).toHaveProperty('timeout-minutes')
  }
})

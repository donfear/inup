import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

/**
 * The Action's `outdated` and `vulnerable` outputs, read from the JSON report by a snippet in
 * action.yml. It is extracted rather than retyped, so that this fails when the real one drifts.
 */
const actionYml = readFileSync(join(process.cwd(), 'action.yml'), 'utf8')

function extractSnippet(): string {
  const start = actionYml.indexOf('SUMMARY=$(REPORT=')
  expect(start, 'action.yml no longer reads the summary').toBeGreaterThan(-1)
  const last = `echo "vulnerable=\${VULNERABLE}" >> "$GITHUB_OUTPUT"`
  return actionYml.slice(start, actionYml.indexOf(last, start) + last.length)
}

// GitHub runs the Action with bash; on Windows a bare `bash` may be WSL, which has no Node.
const bashAvailable =
  process.platform !== 'win32' && spawnSync('bash', ['-c', 'exit 0']).status === 0

describe.skipIf(!bashAvailable)('action.yml outputs', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inup-action-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const outputsFor = (report: string) => {
    const file = join(dir, 'report.json')
    const outputs = join(dir, 'outputs')
    writeFileSync(file, report)
    writeFileSync(outputs, '')
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${extractSnippet()}`], {
      env: { ...process.env, REPORT: file, GITHUB_OUTPUT: outputs },
      encoding: 'utf8',
    })
    expect(result.status, result.stderr).toBe(0)
    return readFileSync(outputs, 'utf8')
  }

  it('passes both counts on', () => {
    const report = JSON.stringify({ summary: { outdated: 12, vulnerable: 0 } })
    expect(outputsFor(report)).toBe('outdated=12\nvulnerable=0\n')
    expect(outputsFor(report.replace('0', '3'))).toBe('outdated=12\nvulnerable=3\n')
  })

  it('leaves vulnerable empty when nothing could be checked, instead of saying 0', () => {
    const report = JSON.stringify({ summary: { outdated: 2, vulnerable: null, auditFailed: 2 } })
    expect(outputsFor(report)).toBe('outdated=2\nvulnerable=\n')
  })

  it.each(['', 'not json', '{}'])('does not claim a clean audit for the report %o', (report) => {
    expect(outputsFor(report)).toBe('outdated=0\nvulnerable=\n')
  })
})

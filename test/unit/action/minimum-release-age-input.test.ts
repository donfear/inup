import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The Action validates `minimum-release-age` in shell, before inup ever runs, so a typo'd
 * window fails the job instead of silently disabling the guard — the precise failure this
 * feature exists to prevent, one layer up.
 *
 * The snippet is extracted from action.yml rather than retyped here: a copy would keep
 * passing after the real one drifted.
 */
const actionYml = readFileSync(join(process.cwd(), 'action.yml'), 'utf8')

function extractValidation(): string {
  const start = actionYml.indexOf('case "$MINIMUM_RELEASE_AGE" in')
  expect(start, 'action.yml no longer validates MINIMUM_RELEASE_AGE').toBeGreaterThan(-1)
  const end = actionYml.indexOf('esac', start)
  const block = actionYml.slice(start, end + 'esac'.length)
  // The step body is indented inside the YAML block scalar; bash does not care, but
  // dedenting keeps a failure message readable.
  return block
    .split('\n')
    .map((line) => line.replace(/^ {8}/, ''))
    .join('\n')
}

const bashAvailable = spawnSync('bash', ['-c', 'exit 0']).status === 0

const runValidation = (value: string) =>
  spawnSync('bash', ['-c', `set -euo pipefail\n${extractValidation()}\necho ACCEPTED`], {
    env: { ...process.env, MINIMUM_RELEASE_AGE: value },
    encoding: 'utf8',
  })

describe.skipIf(!bashAvailable)('action.yml minimum-release-age validation', () => {
  it.each(['10080', '0', '1', '525600', ''])('accepts %o', (value) => {
    const result = runValidation(value)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('ACCEPTED')
  })

  it.each(['abc', '7.5', '-1', '10080 ', '1e5', '0x10', '7d'])(
    'fails the job on %o rather than running without a cooldown',
    (value) => {
      const result = runValidation(value)
      expect(result.status).toBe(1)
      expect(result.stdout + result.stderr).toContain('invalid minimum-release-age')
    }
  )

  it('names the offending value and the accepted form in the error', () => {
    const result = runValidation('7 days')
    expect(result.stdout + result.stderr).toContain("'7 days' is not valid")
    expect(result.stdout + result.stderr).toContain('whole number of minutes')
    // Empty does not turn a cooldown off that the project or its package manager sets; 0 does.
    expect(result.stdout + result.stderr).toContain('0 to turn the cooldown off')
    expect(result.stdout + result.stderr).not.toContain('empty to disable')
  })
})

describe('action.yml wiring', () => {
  it('declares the input and forwards it to the CLI only when set', () => {
    expect(actionYml).toContain('minimum-release-age:')
    // Empty leaves the cooldown to the config files, and an empty --minimum-release-age would
    // be rejected by the CLI, so the flag must be omitted rather than passed blank.
    expect(actionYml).toContain('if [ -n "$MINIMUM_RELEASE_AGE" ]; then')
    expect(actionYml).toContain('ARGS+=(--minimum-release-age "$MINIMUM_RELEASE_AGE")')
  })
})

// Git Bash and its programs take their time on a busy Windows machine.
describe.skipIf(!bashAvailable)('action.yml run step', { timeout: 30_000 }, () => {
  /** What the step prints and outputs after an inup that printed `report`. */
  const runStep = (report: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'inup-action-'))
    try {
      const start = actionYml.search(/REPORT="\$\{RUNNER_TEMP\}/)
      const script = actionYml.slice(start, actionYml.indexOf('- name: Render PR body', start))
      const result = spawnSync(
        'bash',
        ['-c', `set -euo pipefail\nINUP=(printf %s)\nARGS=("$FAKE_REPORT")\n${script}`],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            FAKE_REPORT: report,
            RUNNER_TEMP: dir,
            GITHUB_OUTPUT: join(dir, 'output'),
          },
        }
      )
      return { ...result, output: readFileSync(join(dir, 'output'), 'utf8') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('annotates the run when the cooldown holds back a security fix', () => {
    const held = runStep('{"summary":{"outdated":0,"vulnerable":2,"heldFixes":1}}')
    expect(held.status, held.stderr).toBe(0)
    expect(held.output).toContain('outdated=0\nvulnerable=2\n')
    expect(held.stdout).toContain('::warning title=inup: security fix held back::1 package(s)')
    expect(held.stdout).not.toContain('no fix')
  })

  it('annotates the run for a fresh vulnerable version without a fix', () => {
    const installedInCooldown = { ageMinutes: 60 }
    const report = {
      summary: { outdated: 0, vulnerable: 4, heldFixes: 1 },
      vulnerableWithoutUpdate: [
        { name: 'open', installedInCooldown, vulnerability: {} },
        { name: 'open', installedInCooldown, vulnerability: {} }, // In another workspace
        { name: 'fixed', installedInCooldown, vulnerability: { heldFix: { version: '1.0.1' } } },
        { name: 'settled', vulnerability: {} },
      ],
    }
    const { stdout, output } = runStep(JSON.stringify(report))
    expect(output).toContain('outdated=0\nvulnerable=4\n')
    expect(stdout).toContain('::warning title=inup: security fix held back::1 package(s)')
    expect(stdout).toContain('::warning title=inup: vulnerable version, no fix::1 package(s)')
  })

  it.each([
    ['none held', '{"summary":{"outdated":3,"vulnerable":2,"heldFixes":0}}', 3, 2],
    ['an older inup', '{"summary":{"outdated":3,"vulnerable":2}}', 3, 2],
    ['no report', '', 0, ''],
  ])('says nothing with %s', (_label, report, outdated, vulnerable) => {
    const result = runStep(report)
    expect(result.status, result.stderr).toBe(0)
    expect(result.output).toContain(`outdated=${outdated}\nvulnerable=${vulnerable}\n`)
    expect(result.stdout).not.toContain('::warning')
  })
})

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { takeEarlyHint } from '../../../src/shared/cooldown'

const baseSummary = { total: 0, outdated: 0, major: 0, vulnerable: 0 }

// Import via an explicit file:// URL rather than a relative specifier: Vite's SSR module
// runner externalizes .mjs files, and on Windows a relative specifier through that path
// resolves/transforms incorrectly and throws a SyntaxError at import time.
const actionModuleUrl = pathToFileURL(join(process.cwd(), 'action/render-pr-body.mjs')).href

async function renderPrBody(report: object): Promise<string> {
  const { render } = await import(actionModuleUrl)
  return `${render(report)}\n`
}

function writeTempFile(content: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'inup-pr-body-'))
  const path = join(dir, 'report.json')
  writeFileSync(path, content, 'utf8')
  return { dir, path }
}

function renderFromStdin(input: string) {
  return spawnSync(process.execPath, ['action/render-pr-body.mjs', '-'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    input,
  })
}

describe('render-pr-body action helper', () => {
  it('renders the empty up-to-date body', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 12 },
      outdated: [],
    })

    expect(body).toContain(
      'Scanned **12** declared dependencies: **0** outdated, **0** upgraded in this PR, **0** with a bigger update than inup makes by default, **0** with a known vulnerability.\n'
    )
    expect(body).toContain('Everything is up to date. 🎉')
    expect(body).not.toContain('### Updates')
  })

  it('shows applied in-range targets with the package.json version prefix preserved', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { total: 3, outdated: 3, major: 0, vulnerable: 0 },
      outdated: [
        {
          name: 'caret-package',
          current: '^7.3.1',
          range: '7.3.2',
          latest: '7.3.2',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
        },
        {
          name: 'tilde-package',
          current: '~2.1.0',
          range: '2.1.4',
          latest: '2.1.4',
          type: 'devDependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
        },
        {
          name: 'exact-package',
          current: '1.0.0',
          range: '1.0.1',
          latest: '1.0.1',
          type: 'optionalDependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
        },
      ],
    })

    expect(body).toContain('- `caret-package` `^7.3.1` → `^7.3.2` (dependencies)')
    expect(body).toContain('- `tilde-package` `~2.1.0` → `~2.1.4` (devDependencies)')
    expect(body).toContain('- `exact-package` `1.0.0` → `1.0.1` (optionalDependencies)')
    expect(body).toContain(
      '| `caret-package` | `^7.3.1` | `7.3.2` | `7.3.2` | dependencies | ✅ `^7.3.2` | — | — |'
    )
    expect(body).toContain(
      '| `tilde-package` | `~2.1.0` | `2.1.4` | `2.1.4` | devDependencies | ✅ `~2.1.4` | — | — |'
    )
  })

  it('has one line for a package that several files declare, and counts both', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 8, outdated: 2 },
      outdated: [
        {
          name: '@scope/pkg',
          current: '^1.0.0',
          range: '1.1.0',
          latest: '1.1.0',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
        },
        {
          name: '@scope/pkg',
          current: '^1.0.0',
          range: '1.1.0',
          latest: '1.1.0',
          type: 'devDependencies',
          packageJsonPath: '/repo/packages/app/package.json',
          hasMajorUpdate: false,
        },
      ],
    })

    expect(body).toContain('**2** outdated (**1** different package(s)), **2** upgraded in this PR')
    expect(body.match(/\| `@scope\/pkg` \|/g)).toHaveLength(1)
    expect(body).toContain('- `@scope/pkg` `^1.0.0` → `^1.1.0` (dependencies, devDependencies)\n')
  })

  it('marks major-only updates as not applied and lists them separately', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 1, outdated: 1, major: 1 },
      outdated: [
        {
          name: 'major-only',
          current: '^4.0.0',
          range: '4.0.0',
          latest: '5.0.0',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: true,
        },
      ],
    })

    expect(body).toContain('_No upgrades were applied — see the sections below._')
    expect(body).toContain(
      '| `major-only` | `^4.0.0` | — | `5.0.0` | dependencies | — | ⚠️ yes | — |'
    )
    expect(body).toContain('### ⏭️ Bigger updates than inup makes by default (not applied)')
    expect(body).toContain(
      '- `major-only` (current `^4.0.0`) → **`5.0.0`** (dependencies) — ⚠️ **major**\n'
    )
  })

  it('never lists a peer range as applied, and keeps it apart from the same dependency', async () => {
    // --apply does not rewrite peerDependencies. Listed first on purpose: deduplication must not
    // let the peer entry stand in for the dependency bump the PR really contains.
    const shared = {
      name: 'lodash',
      current: '^4.0.0',
      range: '4.18.1',
      latest: '5.0.0',
      packageJsonPath: '/repo/package.json',
      hasMajorUpdate: true,
    }
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 2, outdated: 2, major: 2 },
      outdated: [
        { ...shared, type: 'peerDependencies' },
        { ...shared, type: 'dependencies' },
      ],
    })

    expect(body).toContain('- `lodash` `^4.0.0` → `^4.18.1` (dependencies)')
    expect(body).not.toContain('→ `^4.18.1` (peerDependencies)')
    expect(body).toContain(
      '| `lodash` | `^4.0.0` | `4.18.1` | `5.0.0` | peerDependencies | — | ⚠️ yes | — |'
    )
    expect(body).toContain(
      '| `lodash` | `^4.0.0` | `4.18.1` | `5.0.0` | dependencies | ✅ `^4.18.1` | ⚠️ yes | — |'
    )
  })

  it('renders security verdicts and advisory fix status for each branch', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 3, outdated: 3, vulnerable: 3 },
      outdated: [
        {
          name: 'range-fix',
          current: '^1.0.0',
          range: '1.0.1',
          latest: '1.0.1',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
          installed: '1.0.1',
          advisoriesByVersion: { '1.0.1': [] },
          vulnerability: {
            count: 1,
            highestSeverity: 'critical',
            fixedByRange: true,
            fixedByLatest: true,
            advisories: [
              {
                id: 1,
                title: 'Prototype pollution',
                severity: 'high',
                url: 'https://example.com/range',
                vulnerableVersions: '<1.0.1',
                fixedByRange: true,
                fixedByLatest: true,
              },
            ],
          },
        },
        {
          name: 'major-fix',
          current: '^2.0.0',
          range: '2.0.1',
          latest: '3.0.0',
          type: 'devDependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: true,
          vulnerability: {
            count: 1,
            highestSeverity: 'moderate',
            fixedByRange: false,
            fixedByLatest: true,
            advisories: [
              {
                id: 2,
                title: 'Needs major',
                severity: 'low',
                url: 'https://example.com/major',
                vulnerableVersions: '<3.0.0',
                fixedByRange: false,
                fixedByLatest: true,
              },
            ],
          },
        },
        {
          name: 'no-fix',
          current: '^4.0.0',
          range: '4.0.1',
          latest: '4.0.1',
          type: 'optionalDependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
          vulnerability: {
            count: 1,
            highestSeverity: 'unknown-severity',
            fixedByRange: false,
            fixedByLatest: false,
            advisories: [
              {
                id: 3,
                title: 'Still vulnerable',
                severity: 'info',
                url: 'https://example.com/no-fix',
                vulnerableVersions: '<=4.0.1',
                fixedByRange: false,
                fixedByLatest: false,
              },
            ],
          },
        },
      ],
    })

    expect(body).toContain('### 🔒 Security')
    expect(body).toContain(
      '| `range-fix` | `^1.0.0` | `1.0.1` | `1.0.1` | dependencies | ✅ `^1.0.1` | — | 🟢 fixed in this PR |'
    )
    expect(body).toContain(
      '| `major-fix` | `^2.0.0` | `2.0.1` | `3.0.0` | devDependencies | ✅ `^2.0.1` | ⚠️ yes | 🟠 only `3.0.0` would fix it (major) |'
    )
    expect(body).toContain(
      '| `no-fix` | `^4.0.0` | `4.0.1` | `4.0.1` | optionalDependencies | ✅ `^4.0.1` | — | 🔴 not fixed by any upgrade |'
    )
    expect(body).toContain('**3** with a known vulnerability (**1** fixed in this PR).')
    expect(body).toContain('highest 🟣 critical — 🟢 fixed in this PR')
    expect(body).toContain('highest 🟠 moderate — 🟠 only `3.0.0` would fix it (major)')
    expect(body).toContain('highest `unknown-severity` — 🔴 not fixed by any upgrade')
    expect(body).toContain(', 🔴 high, affects `<1.0.1`) — cleared in this PR')
    expect(body).toContain(', 🟡 low, affects `<3.0.0`) — only `3.0.0` would clear it (major)')
    expect(body).toContain(', ℹ️ info, affects `<=4.0.1`) — not cleared by any upgrade')
  })

  it('escapes pipes in table cells', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 1, outdated: 1, vulnerable: 1 },
      outdated: [
        {
          name: 'pkg|name',
          current: '^1.0.0',
          range: '1.0.1',
          latest: '1.0.1',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
          vulnerability: {
            count: 1,
            highestSeverity: 'high',
            fixedByRange: true,
            fixedByLatest: true,
            advisories: [
              {
                id: 1,
                title: 'bad | title',
                severity: 'moderate',
                url: 'https://example.com/pipe',
                vulnerableVersions: '<1.0.1 || >=2.0.0',
                fixedByRange: true,
                fixedByLatest: true,
              },
            ],
          },
        },
      ],
    })

    expect(body).toContain(
      '| `pkg\\|name` | `^1.0.0` | `1.0.1` | `1.0.1` | dependencies | ✅ `^1.0.1` | — | 🟡 declared version raised to one without it, installed version not checked |'
    )
    // Outside of a table the backslash would be shown.
    expect(body).toContain('  - `bad | title` (`https://example.com/pipe`, 🟠 moderate, ')
    expect(body).toContain('affects `<1.0.1 || >=2.0.0`')
  })

  it('annotates catalog-sourced upgrades everywhere they appear', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 2, outdated: 2 },
      outdated: [
        {
          name: 'react',
          current: '^18.2.0',
          range: '18.3.1',
          latest: '19.2.0',
          type: 'dependencies',
          packageJsonPath: '/repo/pnpm-workspace.yaml',
          catalog: 'default',
          hasMajorUpdate: true,
        },
        {
          name: 'ms',
          current: '^2.0.0',
          range: '2.1.3',
          latest: '2.1.3',
          type: 'dependencies',
          packageJsonPath: '/repo/packages/api/package.json',
          hasMajorUpdate: false,
        },
      ],
    })

    // Applied list, table, and skipped-majors all say where the bump lands.
    expect(body).toContain('- `react` `^18.2.0` → `^18.3.1` (dependencies · catalog `default`)')
    expect(body).toContain('| dependencies · catalog `default` |')
    expect(body).toContain(
      '- `react` (current `^18.2.0`) → **`19.2.0`** (dependencies · catalog `default`)'
    )
    // Non-catalog entries stay unannotated.
    expect(body).toContain('- `ms` `^2.0.0` → `^2.1.3` (dependencies)')
  })

  it('keeps a catalog entry distinct from a same-range direct dependency', async () => {
    const shared = {
      current: '^18.2.0',
      range: '18.3.1',
      latest: '18.3.1',
      type: 'dependencies',
      hasMajorUpdate: false,
    }
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 2, outdated: 2 },
      outdated: [
        {
          name: 'react',
          ...shared,
          packageJsonPath: '/repo/pnpm-workspace.yaml',
          catalog: 'default',
        },
        { name: 'react', ...shared, packageJsonPath: '/repo/packages/legacy/package.json' },
      ],
    })

    // Two write locations → two applied lines, not one deduped line.
    expect(body).toContain('- `react` `^18.2.0` → `^18.3.1` (dependencies · catalog `default`)')
    expect(body).toContain('- `react` `^18.2.0` → `^18.3.1` (dependencies)')
  })

  it('falls back to a minimal body for malformed stdin', () => {
    const result = renderFromStdin('{not json')

    expect(result.status).toBe(0)
    expect(result.stdout).toBe(
      '## 📦 Dependency upgrades\n\nSee the diff for upgraded dependencies.\n'
    )
    expect(result.stderr).toContain('render-pr-body:')
  })

  it('reads report JSON from a file path and stdin handle', async () => {
    const { readInput } = await import(actionModuleUrl)
    const file = writeTempFile(
      JSON.stringify({
        schemaVersion: 1,
        summary: { ...baseSummary, total: 4 },
        outdated: [],
      })
    )

    try {
      expect(readInput(['node', 'render-pr-body.mjs', file.path]).summary.total).toBe(4)
      expect(readInput(['node', 'render-pr-body.mjs'], file.path).summary.total).toBe(4)
    } finally {
      rmSync(file.dir, { recursive: true, force: true })
    }
  })

  it('main writes the rendered body for a valid report file', async () => {
    const { main } = await import(actionModuleUrl)
    const file = writeTempFile(
      JSON.stringify({
        schemaVersion: 1,
        summary: { ...baseSummary, total: 2 },
        outdated: [],
      })
    )
    let stdout = ''
    let stderr = ''

    try {
      main({
        argv: ['node', 'render-pr-body.mjs', file.path],
        stdout: { write: (chunk: string) => (stdout += chunk) },
        stderr: { write: (chunk: string) => (stderr += chunk) },
      })
    } finally {
      rmSync(file.dir, { recursive: true, force: true })
    }

    expect(stdout).toContain('Scanned **2** declared dependencies')
    expect(stderr).toBe('')
  })

  it('main writes the fallback body for a malformed report file', async () => {
    const { main } = await import(actionModuleUrl)
    const file = writeTempFile('{not json')
    let stdout = ''
    let stderr = ''

    try {
      main({
        argv: ['node', 'render-pr-body.mjs', file.path],
        stdout: { write: (chunk: string) => (stdout += chunk) },
        stderr: { write: (chunk: string) => (stderr += chunk) },
      })
    } finally {
      rmSync(file.dir, { recursive: true, force: true })
    }

    expect(stdout).toBe('## 📦 Dependency upgrades\n\nSee the diff for upgraded dependencies.\n')
    expect(stderr).toContain('render-pr-body:')
  })

  it('covers small exported helpers used by the process entrypoint', async () => {
    const { isDirectRun } = await import(actionModuleUrl)
    const scriptPath = join(process.cwd(), 'action/render-pr-body.mjs')

    expect(isDirectRun(['node'], pathToFileURL(scriptPath).href)).toBe(false)
    expect(isDirectRun(['node', scriptPath], pathToFileURL(scriptPath).href)).toBe(true)
  })
})

describe('render-pr-body release-age cooldown section', () => {
  const hold = (overrides = {}) => ({
    name: 'axios',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    version: '1.9.0',
    publishedAt: '2024-06-01T00:00:00.000Z',
    ageMinutes: 30,
    eligibleInMinutes: 1410, // a 1-day window, 30 minutes in
    count: 1,
    ...overrides,
  })

  it('renders the held table when nothing was upgraded', async () => {
    // Reporting "up to date" while the cooldown withholds a version would tell a
    // reviewer there is nothing newer — the opposite of what the control means.
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 12, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [hold()],
    })

    expect(body).not.toContain('Everything is up to date. 🎉')
    expect(body).toContain('### ⏳ Held by release-age cooldown')
    expect(body).toContain('| `axios` | `1.9.0` | 30m ago | 23h | 1 | — |')
  })

  it('appends the held table after the upgrade sections', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 5, outdated: 1, heldByCooldown: 1 },
      outdated: [
        {
          name: 'lodash',
          current: '^4.17.20',
          range: '4.17.21',
          latest: '4.17.21',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
        },
      ],
      heldByCooldown: [hold({ ageMinutes: 4320, eligibleInMinutes: 5760, count: 3 })],
    })

    expect(body).toContain('### ✅ Applied in this PR')
    expect(body).toContain('| `axios` | `1.9.0` | 3d ago | 4d | 3 | — |')
    expect(body.indexOf('### Updates')).toBeLessThan(body.indexOf('Held by release-age cooldown'))
  })

  it('collapses monorepo duplicates of the same held version', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 3, heldByCooldown: 2 },
      outdated: [],
      heldByCooldown: [hold(), hold({ packageJsonPath: '/repo/apps/web/package.json' })],
    })

    expect(body.match(/\| `axios` \|/g)).toHaveLength(1)
  })

  it('renders sub-day ages in hours', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 3, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [hold({ ageMinutes: 150, eligibleInMinutes: 90 })],
    })

    expect(body).toContain('| `axios` | `1.9.0` | 2h ago | 1h | 1 | — |')
  })

  it('says "next run" rather than a zero wait for a version about to clear', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 3, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [hold({ ageMinutes: 1440, eligibleInMinutes: 0 })],
    })

    expect(body).toContain('| next run |')
  })

  it('warns in the PR body when the cooldown could not act', async () => {
    // In CI nobody reads stderr; the PR body is the only place a reviewer would learn
    // the supply-chain guard they configured did nothing.
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 12, heldByCooldown: 0 },
      outdated: [],
      heldByCooldown: [],
      cooldown: { minimumReleaseAge: 10080, publishTimesAvailable: false },
    })

    expect(body).toContain('[!WARNING]')
    expect(body).toContain('The release-age cooldown (7d) had **no effect** on this run')
    expect(body).toContain('the registry returned no publish times')
  })

  it('stays quiet when the cooldown ran normally', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 12, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [hold()],
      cooldown: { minimumReleaseAge: 10080, publishTimesAvailable: true },
    })

    expect(body).not.toContain('[!WARNING]')
    expect(body).toContain('Held by release-age cooldown')
  })

  it('names where the cooldown was set, which need not be the input of this Action', async () => {
    const body = (publishTimesAvailable: boolean) =>
      renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 12, heldByCooldown: 1 },
        outdated: [],
        heldByCooldown: [hold()],
        cooldown: { minimumReleaseAge: 10080, source: '.yarnrc.yml', publishTimesAvailable },
      })

    for (const text of [await body(true), await body(false)]) {
      expect(text).toContain('release-age cooldown (7d, from `.yarnrc.yml`)')
      expect(text).not.toContain('minimum-release-age')
    }
  })

  it('does not quote the inup config file as if it were the name of a file', async () => {
    const source = 'the inup config file'
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 12, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [hold()],
      cooldown: { minimumReleaseAge: 10080, source, publishTimesAvailable: true },
    })

    expect(body).toContain('release-age cooldown (7d, from the inup config file)')
  })

  it('warns about a fresh vulnerable version that nothing fixes, and claims no fix', async () => {
    const vulnerability = {
      count: 1,
      highestSeverity: 'critical',
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [],
    }
    const age = { publishedAt: '2024-06-01', ageMinutes: 4320, eligibleInMinutes: 5760 }
    const fresh = (name: string, over = {}) => ({
      name,
      current: '^3.10.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      latest: '3.9.0',
      reason: 'noFix',
      installedInCooldown: age,
      vulnerability,
      ...over,
    })
    const newer = hold({ name: '@acme/held', current: '^3.10.0', version: '3.10.1' })
    const heldFix = { version: '4.0.0', ageMinutes: 60, eligibleInMinutes: 60, clears: 1 }
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 6, vulnerable: 6 },
      outdated: [],
      heldByCooldown: [
        { ...newer, vulnerability },
        hold({ name: '@acme/fixed', vulnerability: { ...vulnerability, heldFix } }),
        hold({ name: '@acme/calm' }),
      ],
      vulnerableWithoutUpdate: [
        fresh('@acme/bad'),
        fresh('@acme/bad', { packageJsonPath: '/repo/apps/web/package.json' }),
        fresh('@acme/held', { heldByCooldown: newer }),
        fresh('@acme/lost', { heldByCooldown: newer, reason: 'notChecked' }),
        fresh('@acme/capped', { latest: '4.0.0', reason: 'ignoreMajor' }),
        fresh('@acme/both', { vulnerability: { ...vulnerability, ignoredFix: heldFix } }),
        fresh('@acme/fixed', { vulnerability: { ...vulnerability, heldFix } }),
        fresh('@acme/settled', { installedInCooldown: undefined }),
      ],
      unaudited: [{ registry: 'r', reason: 'offline', packages: ['@acme/unchecked'] }],
      cooldown: { minimumReleaseAge: 10080, source: '.npmrc', publishTimesAvailable: true },
    })

    expect(body).toContain(
      '> No upgrade on offer fixes a known vulnerability in a version that is itself inside the release-age cooldown (7d, from `.npmrc`). Consider an older version until there is a fix.'
    )
    const line = (name: string, more = '') =>
      `> - \`${name}\` \`^3.10.0\` — 1 advisory(ies), highest 🟣 critical, published 3d ago.${more}\n`
    expect(body.split(line('@acme/bad'))).toHaveLength(2)
    expect(body).toContain(
      line('@acme/held', ' **`3.10.1`**, which is held back, does not fix it.')
    )
    expect(body).toContain(
      line('@acme/lost', ' Whether **`3.10.1`**, which is held back, fixes it was not checked.')
    )
    expect(body).toContain(
      line('@acme/capped', ' **`4.0.0`** fixes it, but `ignoreMajor` holds it back.')
    )
    expect(body).toContain(
      line('@acme/both', ' **`4.0.0`** fixes it, but `ignoreMajor` and the cooldown hold it back.')
    )
    // Each in one place: a caution, the table of the others, or the one of held versions.
    for (const name of ['bad', 'held', 'lost', 'capped', 'both', 'fixed', 'settled', 'calm']) {
      expect(body.match(new RegExp(`\`@acme/${name}\``, 'g')), name).toHaveLength(1)
    }
    expect(body).toContain('| `@acme/settled` | `^3.10.0` |')
    expect(body).toMatch(/\*\*1\*\* package\(s\) could not be checked .*`@acme\/unchecked`/)
    expect(body).not.toContain('up to date')
  })

  describe('with the fix for a known vulnerability held back', () => {
    const vulnerability = {
      count: 1,
      highestSeverity: 'critical',
      fixedByRange: false,
      fixedByLatest: false,
      heldFix: {
        version: '1.0.1',
        ageMinutes: 60,
        eligibleInMinutes: 10020,
        clears: 1,
        takeEarly: 'add "@acme/vuln@1.0.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml',
      },
      advisories: [],
    }
    const held = (overrides = {}) =>
      hold({ name: '@acme/vuln', current: '^1.0.0', version: '1.0.1', vulnerability, ...overrides })
    const cooldown = {
      minimumReleaseAge: 10080,
      source: 'pnpm-workspace.yaml',
      publishTimesAvailable: true,
    }

    it('says so first, with the version and how to take it, and never "up to date"', async () => {
      const body = await renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 2, vulnerable: 2, heldByCooldown: 1 },
        outdated: [],
        heldByCooldown: [
          held(),
          held({ packageJsonPath: '/repo/apps/web/package.json' }),
          hold({ vulnerability: { ...vulnerability, heldFix: undefined } }),
        ],
        cooldown,
      })

      expect(body).not.toContain('up to date')
      expect(body).toContain(
        '> The release-age cooldown (7d, from `pnpm-workspace.yaml`) holds back the fix for a known vulnerability.'
      )
      const line =
        '> - `@acme/vuln` `^1.0.0` → **`1.0.1`** — 1 advisory(ies), highest 🟣 critical, published 1h ago, 6d left. To take it now: add `@acme/vuln@1.0.1` to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`.'
      expect(body.split(line)).toHaveLength(2)
      expect(body.indexOf('[!CAUTION]')).toBeLessThan(body.indexOf('### ⏳ Held'))
      // The table has the others: what the warning says is not repeated there.
      expect(body.match(/`@acme\/vuln`/g)).toHaveLength(1)
      expect(body).toContain(
        '| `axios` | `1.9.0` | 30m ago | 23h | 1 | 🔴 not fixed by any upgrade |'
      )
    })

    // Made with the function that writes it, so that the two can't come to differ.
    const npm = { key: 'min-release-age-exclude', file: '~/.npmrc', takesVersions: false }
    const yarn = { key: 'npmPreapprovedPackages', file: '.yarnrc.yml', takesVersions: true }
    const bun = { key: 'minimumReleaseAgeExcludes', file: '~/.bunfig.toml', takesVersions: true }
    const own = {
      key: 'minimumReleaseAgeExclude',
      file: 'the inup config file',
      takesVersions: true,
    }
    it.each([
      [
        "npm's list",
        takeEarlyHint('ws', { version: '8.23.0', ageMinutes: 60 }, npm),
        'add `ws` to `min-release-age-exclude` in `~/.npmrc`',
      ],
      [
        "Yarn's list",
        takeEarlyHint('ws', { version: '8.23.0', ageMinutes: 60 }, yarn),
        'add `ws@8.23.0` to `npmPreapprovedPackages` in `.yarnrc.yml`',
      ],
      [
        "Bun's list",
        takeEarlyHint('@a/ws', { version: '8.23.0', ageMinutes: 60 }, bun),
        'add `@a/ws@8.23.0` to `minimumReleaseAgeExcludes` in `~/.bunfig.toml`',
      ],
      [
        'the list of the inup config',
        takeEarlyHint('ws', { version: '8.23.0', ageMinutes: 60 }, own),
        'add `ws@8.23.0` to `minimumReleaseAgeExclude` in the inup config file',
      ],
      [
        'two lists',
        takeEarlyHint('ws', { version: '8.23.0', ageMinutes: 60 }, own, {
          minutes: 1440,
          exclude: [],
          excludeSetting: npm,
        }),
        'add `ws@8.23.0` to `minimumReleaseAgeExclude` in the inup config file and `ws` to `min-release-age-exclude` in `~/.npmrc`',
      ],
      [
        'a sentence that goes on, which is quoted whole',
        'add "ws" to key in .npmrc, then install',
        '`add "ws" to key in .npmrc, then install`',
      ],
      [
        'a sentence that starts with other words, which is quoted whole',
        'first add "ws" to key in .npmrc',
        '`first add "ws" to key in .npmrc`',
      ],
      [
        'a sentence of another kind, which is quoted whole',
        'ask `whoever` runs the registry',
        '``ask `whoever` runs the registry``',
      ],
    ])('says in words how to take it, with code for the names: %s', async (_, takeEarly, said) => {
      const found = { ...vulnerability, heldFix: { ...vulnerability.heldFix, takeEarly } }
      const body = await renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 1, heldByCooldown: 1 },
        outdated: [],
        heldByCooldown: [held({ vulnerability: found })],
      })
      expect(body).toContain(` To take it now: ${said}.\n`)
    })

    it('says how many it fixes, and leaves the wait off once it is over', async () => {
      const heldFix = { ...vulnerability.heldFix, eligibleInMinutes: 0 }
      const body = await renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 1, heldByCooldown: 1 },
        outdated: [],
        heldByCooldown: [
          held({ vulnerability: { ...vulnerability, count: 3, heldFix }, count: 4 }),
        ],
      })

      expect(body).toContain('The release-age cooldown holds back')
      expect(body).toContain(
        '3 advisory(ies), fixes 1, highest 🟣 critical, published 1h ago (+3 more held). To'
      )
    })

    it('says that it has a vulnerability itself, and which version would do more', async () => {
      const ignoredFix = { ...vulnerability.heldFix, version: '3.0.0' }
      const found = { ...vulnerability, heldFix: { ...vulnerability.heldFix, adds: 2 }, ignoredFix }
      const body = await renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 1, heldByCooldown: 1 },
        outdated: [],
        heldByCooldown: [held({ vulnerability: found })],
      })
      expect(body).toContain(
        ' — 1 advisory(ies), fixes 1, has 2 of its own, highest 🟣 critical, published 1h ago, 6d left.'
      )
      expect(body).toContain(
        'in `pnpm-workspace.yaml`. **`3.0.0`** fixes it, but `ignoreMajor` and the cooldown hold it back.\n'
      )
    })

    it('has it next to the upgrades that do not fix it', async () => {
      const upgrade = {
        name: '@acme/vuln',
        current: '^1.0.0',
        range: '1.0.0',
        latest: '2.0.0',
        type: 'dependencies',
        packageJsonPath: '/repo/package.json',
        hasMajorUpdate: true,
        vulnerability: { ...vulnerability, fixedByLatest: true },
      }
      const body = await renderPrBody({
        schemaVersion: 2,
        summary: { ...baseSummary, total: 1, outdated: 1, vulnerable: 1, heldByCooldown: 1 },
        outdated: [upgrade],
        heldByCooldown: [held({ vulnerability: upgrade.vulnerability })],
        cooldown,
      })

      expect(body.indexOf('[!CAUTION]')).toBeLessThan(body.indexOf('### Updates'))
      expect(body).toContain(
        '🟠 only `2.0.0` would fix it (major), `1.0.1` fixes it but is held by the cooldown'
      )
    })

    it('says in the tables what each version that is kept out does', async () => {
      const heldFix = { version: '1.0.1', clears: 1 }
      const ignoredFix = { version: '3.0.0', clears: 2 }
      const verdict = async (more: object) => {
        const found = { count: 2, highestSeverity: 'high', advisories: [], ...more }
        const body = await renderPrBody({
          schemaVersion: 2,
          summary: { ...baseSummary, total: 1, outdated: 1, vulnerable: 1 },
          outdated: [
            {
              name: 'a',
              current: '^1.0.0',
              range: '^1.0.0',
              latest: '2.0.0',
              vulnerability: found,
            },
          ],
        })
        return / \| ([^|]+) \|\n\n### 🔒/.exec(body)?.[1]
      }
      expect(await verdict({ heldFix, ignoredFix })).toBe(
        '🔴 not fixed by any upgrade, `1.0.1` fixes 1 but is held by the cooldown, `3.0.0` fixes it but `ignoreMajor` and the cooldown hold it back'
      )
      expect(await verdict({ fixUnknown: true, ignoredFix: { ...ignoredFix, adds: 1 } })).toBe(
        '⚪ not checked whether an upgrade fixes it, `3.0.0` fixes 2, has 1 of its own but `ignoreMajor` and the cooldown hold it back'
      )
    })
  })

  it('omits the section for a schemaVersion 1 report with no held field', async () => {
    const body = await renderPrBody({
      schemaVersion: 1,
      summary: { ...baseSummary, total: 12 },
      outdated: [],
    })

    expect(body).toContain('Everything is up to date. 🎉')
    expect(body).not.toContain('Held by release-age cooldown')
  })

  it('lists packages held by a pinned pnpm patch and never marks them applied', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 2, outdated: 1 },
      outdated: [
        {
          name: 'next',
          current: '^16.3.5',
          range: '16.4.0',
          latest: '16.4.0',
          type: 'dependencies',
          packageJsonPath: '/repo/package.json',
          hasMajorUpdate: false,
          heldByPatch: 'next@16.3.5',
        },
      ],
    })

    expect(body).not.toContain('### ✅ Applied in this PR')
    expect(body).toContain('_No upgrades were applied — see the sections below._')
    expect(body).toContain(
      '| `next` | `^16.3.5` | `16.4.0` | `16.4.0` | dependencies | — | — | — |'
    )
    expect(body).toContain('### 🩹 Held by pnpm patch (not applied)')
    expect(body).toContain('**never upgraded automatically**')
    expect(body).toContain('| `next` | `^16.3.5` | `16.4.0` | `next@16.3.5` |')
  })

  it('lists upgrades --verify put back and never marks them applied', async () => {
    const entry = {
      current: '^1.0.0',
      range: '1.2.0',
      latest: '1.2.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      hasMajorUpdate: false,
    }
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 2, outdated: 2 },
      outdated: [
        { ...entry, name: 'kept' },
        { ...entry, name: 'broken', revertedByVerify: 'npm test' },
      ],
    })

    expect(body).toContain(
      '### ✅ Applied in this PR\n\n- `kept` `^1.0.0` → `^1.2.0` (dependencies)\n\n'
    )
    expect(body).toContain('| `broken` | `^1.0.0` | `1.2.0` | `1.2.0` | dependencies | — | — | — |')
    expect(body).toContain('### ↩️ Reverted: fails `npm test`')
    expect(body).toContain('they are **not in this PR**')
    expect(body).toContain('| `broken` | `^1.0.0` | `1.2.0` |')
    expect(body).not.toContain('install fails')
  })

  it('says which upgrades --verify put back because the install failed', async () => {
    const entry = {
      current: '^1.0.0',
      range: '1.2.0',
      latest: '1.2.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      hasMajorUpdate: false,
      revertedByVerify: 'npm test',
    }
    const summary = { ...baseSummary, total: 2, outdated: 2 }
    const uninstallable = { ...entry, name: 'uninstallable', installFailed: true }
    const both = await renderPrBody({
      schemaVersion: 2,
      summary,
      outdated: [uninstallable, { ...entry, name: 'broken' }],
    })
    const [, failsTests, failsInstall] = both.split('### ↩️ Reverted: ')
    expect(failsTests).toMatch(/^fails `npm test`\n/)
    expect(failsTests).toContain('| `broken` | `^1.0.0` | `1.2.0` |')
    expect(failsTests).not.toContain('| `uninstallable` |')
    expect(failsInstall).toMatch(/^the install fails\n/)
    expect(failsInstall).toContain('they are **not in this PR**')
    expect(failsInstall).toContain('| `uninstallable` | `^1.0.0` | `1.2.0` |')

    const one = await renderPrBody({ schemaVersion: 2, summary, outdated: [uninstallable] })
    expect(one).not.toContain('npm test')
  })
})

describe('render-pr-body with a failed audit', () => {
  const entry = (name: string, overrides = {}) => ({
    name,
    current: '^1.0.0',
    range: '1.1.0',
    latest: '1.1.0',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    hasMajorUpdate: false,
    ...overrides,
  })

  it('names the packages that were not checked, next to those that were', async () => {
    const vulnerability = {
      count: 1,
      highestSeverity: 'high',
      fixedByRange: true,
      fixedByLatest: true,
      advisories: [],
    }
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 4, outdated: 4, vulnerable: 1, auditFailed: 1 },
      outdated: [
        entry('axios', { vulnerability, installed: '1.1.0', advisoriesByVersion: { '1.1.0': [] } }),
        entry('left-pad'),
        entry('@acme/x', { auditFailed: true }),
        entry('@acme/x', { auditFailed: true, packageJsonPath: '/repo/app/package.json' }),
      ],
    })

    expect(body).toContain('**1** with a known vulnerability (**1** fixed in this PR).')
    expect(body).toContain(
      '> [!WARNING]\n> **1** package(s) could not be checked for known vulnerabilities, because the request to their registry failed: `@acme/x`. They may have some. The log of the workflow run has the reason.'
    )
    expect(body).toContain(
      '| `@acme/x` | `^1.0.0` | `1.1.0` | `1.1.0` | dependencies | ✅ `^1.1.0` | — | not checked |'
    )
    expect(body).toContain(
      '| `left-pad` | `^1.0.0` | `1.1.0` | `1.1.0` | dependencies | ✅ `^1.1.0` | — | — |'
    )
  })

  it('names packages the cooldown holds back that were not checked, too', async () => {
    const held = {
      name: '@acme/x',
      current: '^1.0.0',
      version: '1.1.0',
      ageMinutes: 60,
      eligibleInMinutes: 60,
      count: 1,
      auditFailed: true,
    }
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 1, vulnerable: null, auditFailed: 1, heldByCooldown: 1 },
      outdated: [],
      heldByCooldown: [held],
      cooldown: { minimumReleaseAge: 1440, source: '.npmrc', publishTimesAvailable: true },
    })

    expect(body).toContain('**1** package(s) could not be checked')
    expect(body).toContain('| `@acme/x` | `1.1.0` | 1h ago | 1h | 1 | not checked |')
  })

  it('does not count vulnerabilities when nothing was checked, and names five packages', async () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 7, outdated: 7, vulnerable: null, auditFailed: 7 },
      outdated: names.map((name) => entry(name, { auditFailed: true })),
    })

    expect(body).toContain('than inup makes by default, not checked for known vulnerabilities.')
    expect(body).not.toContain('with a known vulnerability')
    expect(body).toContain('**7** package(s)')
    expect(body).toContain('`a`, `b`, `c`, `d`, `e` and 2 more.')
  })

  it('says nothing about a clean audit', async () => {
    const body = await renderPrBody({
      schemaVersion: 2,
      summary: { ...baseSummary, total: 1, outdated: 1, auditFailed: 0 },
      outdated: [entry('axios')],
    })

    expect(body).toContain('**0** with a known vulnerability.')
    expect(body).not.toContain('[!WARNING]')
  })
})

describe('render-pr-body with vulnerabilities that no upgrade on offer fixes', () => {
  const advisory = (ghsa: string, overrides = {}) => ({
    id: 1,
    title: `[merge](https://evil.example) ${ghsa}`,
    severity: 'high',
    url: `https://github.com/advisories/${ghsa}`,
    vulnerableVersions: '<9.0.0',
    fixedByRange: false,
    fixedByLatest: false,
    ...overrides,
  })
  const open = (name: string, reason: string, overrides: object = {}, vulnerability = {}) => ({
    name,
    current: '^1.0.0',
    latest: '1.0.0',
    type: 'dependencies',
    packageJsonPath: '/repo/package.json',
    reason,
    vulnerability: {
      count: 1,
      highestSeverity: 'high',
      fixedByRange: false,
      fixedByLatest: false,
      advisories: [advisory('GHSA-aaaa-bbbb-cccc')],
      ...vulnerability,
    },
    ...overrides,
  })
  const report = (vulnerableWithoutUpdate: object[], more = {}) => ({
    schemaVersion: 2,
    summary: { ...baseSummary, total: 4, vulnerable: vulnerableWithoutUpdate.length },
    outdated: [],
    heldByCooldown: [],
    vulnerableWithoutUpdate,
    unaudited: [],
    ignored: [],
    ...more,
  })
  const SECTION = '### 🔓 Known vulnerabilities without an upgrade'

  const ignoredFix = { version: '3.0.0', clears: 1, ageMinutes: 60, eligibleInMinutes: 60 }

  it('names them, with what keeps the fix away, and is never "up to date"', async () => {
    const body = await renderPrBody(
      report([
        open('request', 'noFix'),
        open('request', 'noFix', { packageJsonPath: '/repo/app/package.json' }),
        open('capped', 'ignoreMajor', { latest: '2.0.0' }),
        open('worse', 'noFix', { latest: '2.0.0', heldByCooldown: { version: '1.0.1' } }),
        open('lost', 'notChecked'),
        open('both', 'ignoreMajorAndCooldown', {}, { ignoredFix }),
        open('some', 'ignoreMajorAndCooldown', {}, { ignoredFix: { ...ignoredFix, adds: 2 } }),
      ])
    )
    expect(body).not.toContain('up to date')
    expect(body).toContain('**7** with a known vulnerability (**7** without an upgrade).')
    expect(body).toContain(SECTION)
    const row = (name: string, why: string) =>
      `| \`${name}\` | \`^1.0.0\` | 1 advisory(ies), highest 🔴 high: [GHSA-aaaa-bbbb-cccc](https://github.com/advisories/GHSA-aaaa-bbbb-cccc) | ${why} |`
    expect(body.split(row('request', 'no version on offer fixes it'))).toHaveLength(2)
    expect(body).toContain(row('capped', '`2.0.0` fixes it, `ignoreMajor` holds it back'))
    expect(body).toContain(row('worse', 'no version on offer fixes it'))
    expect(body).toContain(row('lost', 'not checked whether a version fixes it'))
    const keptOut = '`ignoreMajor` and the cooldown hold it back'
    expect(body).toContain(row('both', `\`3.0.0\` fixes it, ${keptOut}`))
    expect(body).toContain(row('some', `\`3.0.0\` fixes 1, has 2 of its own, ${keptOut}`))
  })

  it('links only to advisories, and shows nothing else the registry wrote', async () => {
    const advisories = [
      advisory('GHSA-aaaa-bbbb-cccc'),
      advisory('GHSA-dddd-eeee-ffff', { url: 'https://evil.example/GHSA-dddd-eeee-ffff' }),
      advisory('x', { url: 'https://github.com/advisories/x) [y](https://evil.example' }),
    ]
    const body = await renderPrBody(
      report([open('request', 'noFix', {}, { count: 3, advisories })])
    )
    expect(body).toContain('3 advisory(ies), highest 🔴 high: [GHSA-aaaa-bbbb-cccc](https://')
    expect(body).not.toContain('evil.example')

    const without = await renderPrBody(report([open('request', 'noFix', {}, { advisories: [] })]))
    expect(without).toContain('| 1 advisory(ies), highest 🔴 high | no version on offer fixes it |')
  })

  it('has them next to the upgrades', async () => {
    const outdated = [
      {
        name: 'zod',
        current: '^1.0.0',
        range: '1.1.0',
        latest: '1.1.0',
        type: 'dependencies',
        packageJsonPath: '/repo/package.json',
        hasMajorUpdate: false,
      },
    ]
    const summary = { ...baseSummary, total: 2, outdated: 1, vulnerable: 1 }
    const body = await renderPrBody(report([open('request', 'noFix')], { outdated, summary }))
    expect(body).toContain('**1** with a known vulnerability (**1** without an upgrade).')
    expect(body.indexOf(SECTION)).toBeGreaterThan(body.indexOf('### Updates'))
  })

  it('leaves a fix that the cooldown holds back to the warning about it', async () => {
    const heldFix = { version: '1.0.1', clears: 1, ageMinutes: 60, eligibleInMinutes: 60 }
    const { vulnerability } = open('waiting', 'heldByCooldown', {}, { heldFix })
    const held = {
      name: 'waiting',
      current: '^1.0.0',
      version: '1.0.1',
      ageMinutes: 60,
      eligibleInMinutes: 60,
      count: 1,
      vulnerability,
    }
    const body = await renderPrBody(
      report([open('waiting', 'heldByCooldown', {}, { heldFix })], { heldByCooldown: [held] })
    )
    expect(body).toContain('holds back the fix for a known vulnerability')
    expect(body).toContain('**1** with a known vulnerability (**1** without an upgrade).')
    expect(body).not.toContain(SECTION)
  })

  it('does not say that an upgrade fixes nothing when nobody was asked', async () => {
    const vulnerability = {
      count: 1,
      highestSeverity: 'high',
      fixedByRange: false,
      fixedByLatest: false,
      fixUnknown: true,
      advisories: [advisory('GHSA-aaaa-bbbb-cccc')],
    }
    const entry = { ...open('zod', ''), range: '1.1.0', latest: '1.1.0', vulnerability }
    const body = await renderPrBody(report([], { outdated: [entry] }))
    expect(body).toContain(' | ⚪ not checked whether an upgrade fixes it |')
    expect(body).toContain(' — not checked whether an upgrade clears it\n')
    expect(body).not.toContain('not cleared by any upgrade')
    expect(body).not.toContain('not fixed by any upgrade')
  })

  it('names packages that were not audited when there is nothing to upgrade', async () => {
    const unaudited = [
      { registry: 'https://npm.acme.dev', reason: 'HTTP 503', packages: ['@acme/x', '@acme/y'] },
      { registry: null, reason: 'no registry', packages: ['@acme/x'] },
    ]
    const body = await renderPrBody(report([], { unaudited }))
    expect(body).toContain('**2** package(s) could not be checked for known vulnerabilities')
    expect(body).toContain('`@acme/x`, `@acme/y`.')
    expect(body).not.toContain('Everything is up to date')
    expect(body).toContain('No upgrades were found.')
  })
})

describe('render-pr-body with what inup did not check', () => {
  const report = (more: object) => ({ summary: { outdated: 0 }, outdated: [], ...more }) as any

  // The script runs where it was checked out to, so paths are shown from there.
  const at = (path: string) => join(process.cwd(), path)

  it('names the declarations that were not checked, and claims nothing', async () => {
    const skipped = [
      { name: 'x', current: '1.x', packageJsonPath: at('package.json'), reason: 'r' },
      { name: 'x', current: '1.x', packageJsonPath: at('a/package.json'), reason: 'r' },
      { name: 'y', current: 'catalog:', packageJsonPath: at('package.json'), reason: 'r' },
    ]

    const body = await renderPrBody(report({ skipped }))

    expect(body).toContain('Not checked for updates, **2** package(s): `x`, `y`.')
    expect(body).not.toContain('Everything is up to date')
  })

  it('says nothing about a range under peerDependencies', async () => {
    const peer = { type: 'peerDependencies', packageJsonPath: at('package.json'), reason: 'r' }

    const body = await renderPrBody(
      report({ skipped: [{ ...peer, name: 'react', current: '^17 || ^18' }] })
    )

    expect(body).not.toContain('Not checked')
    expect(body).toContain('Everything is up to date')
  })

  it('names a peer whose catalog reference leads nowhere', async () => {
    const skipped = [
      { name: 'react', current: 'catalog:', type: 'peerDependencies', reason: 'r' },
      { name: 'vue', current: '3.x', type: 'peerDependencies', reason: 'r' },
    ]

    const body = await renderPrBody(report({ skipped }))

    expect(body).toContain('Not checked for updates, **1** package(s): `react`.')
  })

  it('warns about folders that could not be opened', async () => {
    const unreadableFolders = [{ path: at('data'), reason: 'EACCES' }]

    const body = await renderPrBody(report({ unreadableFolders }))

    expect(body).toContain('**1** folder(s) could not be opened')
    expect(body).toContain('data')
    expect(body).not.toContain('Everything is up to date')
  })

  it('names the folder of the run by a dot', async () => {
    const unreadableFolders = [{ path: process.cwd(), reason: 'EACCES' }]

    const body = await renderPrBody(report({ unreadableFolders }))

    expect(body).toContain('could not be opened, so packages in them were not checked: `.`.')
  })

  it('calls the files by what they are', async () => {
    const unreadable = [{ packageJsonPath: at('pnpm-workspace.yaml'), reason: 'r' }]

    const body = await renderPrBody(report({ unreadable }))

    expect(body).toContain('**1** file(s) could not be read')
    expect(body).toContain('pnpm-workspace.yaml')
  })
})

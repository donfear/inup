import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The highest version number is not always the version the author means: the registry's `latest` tag
 * says which it is, a deprecated version is taken back, and a prerelease is for those who asked for one.
 *
 * Real chain, from the options to the files on the disk: `runCli` against a registry on this machine.
 * Only the install is stubbed.
 */

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), home: '' }))

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocks.home }
})

// Not the config, nor the caches, of whoever runs the test.
vi.mock('env-paths', () => ({
  default: () => ({ config: '/nowhere/config', cache: '/nowhere/cache' }),
}))

vi.mock('../../src/shared/registry/version-checker', () => ({
  checkForUpdateAsync: async () => null,
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})

import { runCli } from '../../src/cli'
import { setEtagCacheEnabled } from '../../src/shared/http/etag-store'
import { clearPackageCache } from '../../src/shared/registry/npm-registry'
import { clearRegistryTargetCache } from '../../src/shared/registry/registry-config'
import { isolateNpmConfig } from '../helpers/isolate-npm-config'
import { startRegistry } from '../helpers/local-registry.mjs'

const OLD = 24 * 60
/** All of them a while ago. */
const published = (...versions: string[]) =>
  Object.fromEntries(versions.map((version) => [version, OLD]))

const HASHES = [
  '0.0.0-canary-1620f7b9-20261111',
  '0.0.0-canary-2363bc2b-20261105',
  '0.0.0-canary-fdd90a9f-20190705',
]
const PACKAGES: Record<string, Record<string, number>> = {
  // Like react-native: 1000.0.0 was published by accident.
  accident: published('0.79.0', '0.79.7', '0.89.1', '1000.0.0'),
  // The tag is within the major version, and there is more of it above.
  staged: published('1.0.0', '1.1.0', '1.1.1', '1.2.0', '1.2.1', '2.0.0'),
  untagged: published('1.0.0', '1.1.0', '2.0.0'),
  dangling: published('1.0.0', '1.1.0', '2.0.0'),
  // The version the tag is on came out an hour ago.
  young: { '1.0.0': OLD, '1.1.0': OLD, '1.2.0': 1, '2.0.0': OLD },
  taken: published('1.0.0', '1.0.1', '1.0.2', '1.1.0', '1.2.0'),
  abandoned: published('1.0.0', '1.1.0'),
  // The author put the tag on a beta.
  eager: published('1.0.0', '1.1.0', '2.0.0-beta.1', '2.0.0-beta.2', '2.0.0-beta.3'),
  'only-beta': published('1.0.0-alpha.1', '1.0.0-beta.1'),
  canary: published(...HASHES, '0.9.0'),
  // A beta that has been out for a while: its own release, the next one, and the next major's.
  channel: published('2.0.0-beta.1', '2.0.0-beta.2', '2.0.0', '2.1.0', '3.0.0-rc.1'),
  waiting: published('1.9.0', '2.0.0-beta.1', '2.0.0-canary.7', '2.0.0-rc.1', '3.0.0-beta.1'),
  hole: published('1.0.0', '1.1.0', '2.0.0'),
  // The fix is above the tag, or behind the newest version, and the newest one has another hole.
  backport: published('1.0.0', '1.1.0', '1.1.1', '2.0.0'),
  patched: published('1.0.0', '1.1.0', '1.1.1', '2.0.0'),
  withdrawn: published('1.0.0', '1.1.0'),
  between: published('1.0.0', '1.1.0', '1.2.0'),
  hopeless: published('1.0.0', '1.1.0'),
  hasty: { '1.0.0': OLD, '1.1.0': 1 },
  // Two versions have the fix: the author took back the near one, and the other one is a major update.
  retracted: published('1.0.0', '1.0.1', '2.0.0'),
  steps: published('1.0.0', '2.0.0', '3.0.0'),
  // The release candidate is out, and somebody is still on the previews.
  preview: published('0.9.0', '1.0.0-preview.2', '1.0.0-rc.1', '1.0.0-rc-2363bc2b-20261105'),
  nightly: published('0.9.0', '1.0.0-canary-1620f7b9-20261111', '1.0.0-canary-2363bc2b-20261105'),
  // Like @mui/lab: never anything but betas, and the tag is on the one of the next major version.
  lab: published('7.0.1-beta.25', '7.0.1-beta.26', '9.0.0-beta.11', '9.0.0-beta.12'),
  // The tag is on a prerelease too, but there is a stable version on the way.
  risen: published('2.0.0-beta.1', '2.0.0', '3.0.0-rc.1'),
  crossing: published('2.0.0-beta.1', '2.0.0-beta.2', '2.0.0-canary.7'),
  fickle: published('1.0.0-canary-1620f7b9-20261111', '1.0.0-canary-2363bc2b-20261105'),
  recalled: published('1.0.0-beta.1', '1.0.0-beta.2', '2.0.0-beta.1'),
  sudden: { '1.0.0-beta.1': OLD, '1.0.0-beta.2': OLD, '2.0.0-beta.1': 1 },
}
const TAGS = {
  accident: '0.89.1',
  staged: '1.1.1',
  untagged: null,
  dangling: '9.9.9',
  young: '1.2.0',
  taken: '1.2.0',
  eager: '2.0.0-beta.2',
  waiting: '1.9.0',
  hole: '1.1.0',
  backport: '1.1.0',
  patched: '1.1.0',
  withdrawn: '1.0.0',
  hopeless: '1.0.0',
  hasty: '1.0.0',
  preview: '0.9.0',
  nightly: '0.9.0',
  lab: '9.0.0-beta.11',
  risen: '3.0.0-rc.1',
  crossing: '2.0.0-canary.7',
  fickle: '1.0.0-canary-2363bc2b-20261105',
  recalled: '2.0.0-beta.1',
  sudden: '2.0.0-beta.1',
}
const DEPRECATED = {
  taken: { '1.0.2': 'broken build', '1.2.0': 'use 1.1.0' },
  abandoned: { '1.0.0': 'no longer maintained', '1.1.0': 'no longer maintained' },
  withdrawn: { '1.1.0': 'use another' },
  retracted: { '1.0.1': 'use 2.x' },
  hopeless: { '1.1.0': 'use another' },
  recalled: { '2.0.0-beta.1': 'broken' },
}
const affected = (range: string) => ({ severity: 'high', vulnerable_versions: range })
const ADVISORIES = {
  hole: affected('<2.0.0'),
  backport: affected('<1.1.1 || 2.0.0'),
  patched: affected('<1.1.1'),
  withdrawn: affected('<1.1.0'),
  between: affected('1.0.0 || 1.2.0'),
  hopeless: affected('>=1.0.0'),
  hasty: affected('<1.1.0'),
  retracted: affected('<1.0.1'),
  steps: affected('1.0.0 || 3.0.0'),
}

const above = (name: string, version: string, latestTag: string) => ({
  name,
  version,
  reason: 'aboveLatestTag',
  latestTag,
})

describe('the version on offer is the one the author means', () => {
  let projectDir: string
  let registry: Awaited<ReturnType<typeof startRegistry>>
  let restoreNpmConfig: () => void
  const originalExitCode = process.exitCode

  beforeAll(async () => {
    registry = await startRegistry(PACKAGES, ADVISORIES, { tags: TAGS, deprecated: DEPRECATED })
    setEtagCacheEnabled(false)
  })

  afterAll(async () => {
    setEtagCacheEnabled(true)
    await registry.close()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.spawnSync.mockReturnValue({ status: 0, signal: null })
    projectDir = mkdtempSync(join(tmpdir(), 'inup-latest-tag-'))
    mocks.home = join(projectDir, 'home')
    mkdirSync(mocks.home)
    restoreNpmConfig = isolateNpmConfig(projectDir)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    restoreNpmConfig()
    rmSync(projectDir, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  const read = (file: string) => readFileSync(join(projectDir, file), 'utf8')

  const run = async (
    manifest: Record<string, unknown>,
    flags: Record<string, unknown>,
    files: Record<string, string> = {}
  ) => {
    const all = {
      'pnpm-lock.yaml': '',
      '.npmrc': `registry=${registry.url}\n`,
      'package.json': `${JSON.stringify({ name: 'fixture', ...manifest }, null, 2)}\n`,
      ...files,
    }
    for (const [name, content] of Object.entries(all)) {
      writeFileSync(join(projectDir, name), content)
    }
    clearPackageCache()
    clearRegistryTargetCache()
    const lines: string[] = []
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((message) => {
      errors.push(stripVTControlCharacters(String(message)))
    })
    vi.spyOn(console, 'log').mockImplementation((message) => {
      lines.push(stripVTControlCharacters(String(message)))
    })
    process.exitCode = 0
    const options = { exclude: '', ignore: '', maxDepth: '10', native: false }
    await runCli({ ...options, dir: projectDir, ...flags })
    return { stdout: lines.join('\n'), stderr: errors.join('\n'), exitCode: process.exitCode }
  }

  /** What `--apply` writes for each target: minor, patch, latest. */
  const written = async (name: string, range: string, flags: Record<string, unknown> = {}) => {
    const result: string[] = []
    for (const target of ['minor', 'patch', 'latest']) {
      await run({ dependencies: { [name]: range } }, { apply: true, target, ...flags })
      result.push(JSON.parse(read('package.json')).dependencies[name])
    }
    return result
  }
  const reportOn = async (manifest: Record<string, unknown>, files?: Record<string, string>) =>
    JSON.parse((await run(manifest, { json: true, audit: false }, files)).stdout)

  // The real CLI chain loads cold through dynamic imports: give a busy runner room.
  it.each([
    // The accident is no major to take.
    ['accident', '^0.79.0', ['^0.79.7', '^0.79.7', '^0.89.1']],
    ['accident', '0.79.0', ['0.79.7', '0.79.7', '0.89.1']],
    ['accident', '>=0.79.0', ['>=0.79.7', '>=0.79.7', '>=0.89.1']],
    ['accident', '^0.89.1', ['^0.89.1', '^0.89.1', '^0.89.1']],
    // The ceiling is within the range as well.
    ['staged', '^1.0.0', ['^1.1.1', '^1.0.0', '^1.1.1']],
    ['staged', '~1.1.0', ['~1.1.1', '~1.1.1', '~1.1.1']],
    // Past the tag already: nobody goes back, and the tag has nothing to say.
    ['staged', '^1.2.0', ['^1.2.1', '^1.2.1', '^2.0.0']],
    ['accident', '1000.0.0', ['1000.0.0', '1000.0.0', '1000.0.0']],
    // No tag, or one on a version that doesn't exist.
    ['untagged', '^1.0.0', ['^1.1.0', '^1.0.0', '^2.0.0']],
    ['dangling', '^1.0.0', ['^1.1.0', '^1.0.0', '^2.0.0']],
    // 1.0.2 and 1.2.0 were taken back.
    ['taken', '^1.0.0', ['^1.1.0', '^1.0.1', '^1.1.0']],
    ['taken', '~1.0.0', ['~1.0.1', '~1.0.1', '~1.1.0']],
    // All of it is deprecated: the newest is no worse than the one in use.
    ['abandoned', '^1.0.0', ['^1.1.0', '^1.0.0', '^1.1.0']],
    // The tag on a beta is for those on that beta.
    ['eager', '^1.0.0', ['^1.1.0', '^1.0.0', '^1.1.0']],
    ['eager', '^2.0.0-beta.1', ['^2.0.0-beta.2', '^2.0.0-beta.2', '^2.0.0-beta.2']],
  ])(
    '%s %s: minor, patch and latest write %j',
    async (name, range, expected) => {
      expect(await written(name, range, { audit: false })).toEqual(expected)
    },
    30_000
  )

  it.each([
    // The newest stable one, not the release candidate of another major.
    ['channel', '^2.0.0-beta.1', ['^2.1.0', '^2.0.0', '^2.1.0']],
    // None is newer: the ones of its own release.
    ['waiting', '^2.0.0-beta.1', ['^2.0.0-rc.1', '^2.0.0-rc.1', '^2.0.0-rc.1']],
    // By its hash, the build of 2019 is the highest.
    ['canary', HASHES[0], [HASHES[0], HASHES[0], '0.9.0']],
    // The tag is on a prerelease of the next major version: only the latest goes there.
    ['lab', '^7.0.1-beta.25', ['^7.0.1-beta.26', '^7.0.1-beta.26', '^9.0.0-beta.11']],
    ['lab', '7.0.1-beta.26', ['7.0.1-beta.26', '7.0.1-beta.26', '9.0.0-beta.11']],
    ['lab', '^9.0.0-beta.11', ['^9.0.0-beta.11', '^9.0.0-beta.11', '^9.0.0-beta.11']],
    // Past the tag: nobody goes back.
    ['lab', '^9.0.0-beta.12', ['^9.0.0-beta.12', '^9.0.0-beta.12', '^9.0.0-beta.12']],
    // Or on one of another channel.
    ['crossing', '^2.0.0-beta.1', ['^2.0.0-beta.2', '^2.0.0-beta.2', '^2.0.0-canary.7']],
    // A stable version comes first.
    ['risen', '^2.0.0-beta.1', ['^2.0.0', '^2.0.0', '^2.0.0']],
    ['risen', '^2.0.0', ['^2.0.0', '^2.0.0', '^2.0.0']],
    // Nobody can say which of the two is newer, and one that was taken back is no better.
    ['fickle', '^1.0.0-canary-1620f7b9-20261111', Array(3).fill('^1.0.0-canary-1620f7b9-20261111')],
    ['recalled', '^1.0.0-beta.1', ['^1.0.0-beta.2', '^1.0.0-beta.2', '^1.0.0-beta.2']],
  ])(
    'a prerelease, %s %s: minor, patch and latest write %j',
    async (name, range, expected) => {
      expect(await written(name, range, { audit: false })).toEqual(expected)
    },
    30_000
  )

  it('--save-exact writes the version the tag allows', async () => {
    const flags = { audit: false, saveExact: true }
    expect(await written('accident', '^0.79.0', flags)).toEqual(['0.79.7', '0.79.7', '0.89.1'])
  }, 30_000)

  it('holds for catalogs, peer ranges, ignoreMajor and global packages', async () => {
    const catalog = { 'pnpm-workspace.yaml': 'catalog:\n  accident: ^0.79.0 # native\n' }
    const manifest = {
      dependencies: { accident: 'catalog:' },
      peerDependencies: { staged: '^1.0.0' },
    }
    const report = await reportOn(manifest, catalog)
    const [accident, staged] = report.outdated
    expect(accident).toMatchObject({ catalog: 'default', range: '0.79.7', latest: '0.89.1' })
    expect(staged).toMatchObject({ type: 'peerDependencies', range: '1.1.1', latest: '1.1.1' })
    expect(report.notOffered).toMatchObject([
      { ...above('accident', '1000.0.0', '0.89.1'), catalog: 'default' },
      { ...above('staged', '2.0.0', '1.1.1'), type: 'peerDependencies' },
    ])
    await run(manifest, { apply: true, target: 'latest', audit: false }, catalog)
    expect(read('pnpm-workspace.yaml')).toBe('catalog:\n  accident: ^0.89.1 # native\n')
    expect(JSON.parse(read('package.json'))).toMatchObject(manifest)

    mocks.spawnSync.mockImplementation((command: string) => ({
      status: 0,
      stdout: command.startsWith('npm ls -g')
        ? JSON.stringify({ dependencies: { accident: { version: '0.79.0' } } })
        : '',
    }))
    // The project's npm config has no say there, the user's has.
    const user = { 'home/.npmrc': `registry=${registry.url}\n` }
    await run({}, { global: true, apply: true, target: 'latest', audit: false }, user)
    expect(mocks.spawnSync.mock.calls.at(-1)?.[0]).toBe('npm install -g accident@0.89.1')

    const ignoring = { 'inup.config.json': '{ "ignoreMajor": ["accident"] }' }
    expect(await reportOn({ dependencies: { accident: '^0.79.0' } }, ignoring)).toMatchObject({
      outdated: [{ range: '0.79.7', latest: '0.89.1', majorIgnored: true }],
    })
  }, 30_000)

  it('names in every report what it leaves out, and never says "up to date" over it', async () => {
    const dependencies = {
      accident: '^0.89.1',
      taken: '^1.1.0',
      eager: '^1.1.0',
      'only-beta': '^1.0.0',
    }
    const words = {
      accident: "1000.0.0  above the registry's latest tag (0.89.1)",
      eager: '2.0.0-beta.2  a prerelease',
      'only-beta': '1.0.0-beta.1  a prerelease',
      taken: '1.2.0  deprecated',
    }
    const plain = await run({ dependencies }, { audit: false })
    expect(plain.stdout).toBe(
      [
        'No updates found.',
        '',
        'Not offered (4):',
        ...Object.entries(words).map(([name, line]) => `  ${name}  ${line}`),
      ].join('\n')
    )
    const check = await run({ dependencies }, { check: true, audit: false })
    expect(check).toMatchObject({ stdout: plain.stdout, exitCode: 0 })

    const report = await reportOn({ dependencies })
    expect(report).toMatchObject({ outdated: [], failed: [] })
    expect(report.notOffered).toMatchObject([
      above('accident', '1000.0.0', '0.89.1'),
      { name: 'eager', version: '2.0.0-beta.2', reason: 'prerelease' },
      { name: 'only-beta', version: '1.0.0-beta.1', reason: 'prerelease' },
      { name: 'taken', version: '1.2.0', reason: 'deprecated', deprecated: 'use 1.1.0' },
    ])

    const agent = await run({ dependencies }, { agent: true, audit: false })
    expect(agent.stdout).toContain(
      [
        '## Newer versions that inup does not offer',
        '',
        "- accident 1000.0.0: above the registry's latest tag (0.89.1)",
        '- eager 2.0.0-beta.2: a prerelease',
        '- only-beta 1.0.0-beta.1: a prerelease',
        '- taken 1.2.0: deprecated: `use 1.1.0`',
      ].join('\n')
    )
  }, 30_000)

  it('names the release candidate to somebody on another channel, and no build without an order', async () => {
    const { stdout } = await run(
      { dependencies: { nightly: '1.0.0-canary-1620f7b9-20261111', preview: '^1.0.0-preview.2' } },
      { check: true, audit: false }
    )
    expect(stdout).toBe(
      [
        'No updates found.',
        '',
        'Not offered (1):',
        '  preview  1.0.0-rc.1  a prerelease of another channel',
      ].join('\n')
    )
    const report = await reportOn({ dependencies: { preview: '^1.0.0-preview.2' } })
    expect(report.notOffered).toMatchObject([{ version: '1.0.0-rc.1', reason: 'otherChannel' }])
  }, 30_000)

  it('says where the tag is when it is on a prerelease that is not on offer, unless nobody can tell which is newer', async () => {
    const dependencies = {
      fickle: '1.0.0-canary-1620f7b9-20261111',
      lab: '^7.0.1-beta.25',
      recalled: '^1.0.0-beta.2',
      risen: '^2.0.0',
    }
    const report = await reportOn({ dependencies })
    expect(report.outdated).toMatchObject([
      { name: 'lab', range: '7.0.1-beta.26', latest: '9.0.0-beta.11', hasMajorUpdate: true },
    ])
    const { stdout } = await run({ dependencies }, { audit: false })
    expect(stdout).toBe(
      [
        'lab  ^7.0.1-beta.25 → 9.0.0-beta.11  [dependencies] (major)',
        '',
        '1 package(s) outdated across 1 file(s).',
        '',
        'Not offered (2):',
        '  recalled  2.0.0-beta.1  deprecated',
        '  risen  3.0.0-rc.1  a prerelease',
      ].join('\n')
    )
    const ignoring = { 'inup.config.json': '{ "ignoreMajor": ["lab"] }' }
    const [lab] = (await reportOn({ dependencies: { lab: '^7.0.1-beta.25' } }, ignoring)).outdated
    expect(lab).toMatchObject({ hasMajorUpdate: false, majorIgnored: true })
  }, 30_000)

  it('stays within the channel while the cooldown holds the prerelease the tag is on', async () => {
    const cooldown = { 'pnpm-workspace.yaml': 'minimumReleaseAge: 10080\n' }
    const manifest = { dependencies: { sudden: '^1.0.0-beta.1' } }
    const report = await reportOn(manifest, cooldown)
    expect(report.outdated).toMatchObject([
      {
        range: '1.0.0-beta.2',
        latest: '1.0.0-beta.2',
        heldByCooldown: { version: '2.0.0-beta.1', count: 1 },
      },
    ])
    expect(report.notOffered).toEqual([])
    await run(manifest, { apply: true, target: 'latest', audit: false }, cooldown)
    expect(JSON.parse(read('package.json')).dependencies).toEqual({ sudden: '^1.0.0-beta.2' })
  }, 30_000)

  it('stays below the tag while the cooldown holds the version it is on', async () => {
    const cooldown = { 'pnpm-workspace.yaml': 'minimumReleaseAge: 10080\n' }
    const report = await reportOn({ dependencies: { young: '^1.0.0' } }, cooldown)
    expect(report.outdated).toMatchObject([
      { range: '1.1.0', latest: '1.1.0', heldByCooldown: { version: '1.2.0', count: 1 } },
    ])
    expect(report.notOffered).toMatchObject([above('young', '2.0.0', '1.2.0')])
  }, 30_000)

  it('names a fix that is only above the tag, and leaves it to the reader', async () => {
    const dependencies = { hole: '^1.1.0' }
    const { stdout, exitCode } = await run({ dependencies }, { check: true })
    expect(stdout).toContain(
      "  hole  ^1.1.0  [vuln: 1 high → fixed by 2.0.0, which is above the registry's latest tag (1.1.0)]"
    )
    expect(exitCode).toBe(0)

    const report = JSON.parse((await run({ dependencies }, { json: true })).stdout)
    expect(report.summary).toMatchObject({ outdated: 0, vulnerable: 1, heldFixes: 0 })
    expect(report.vulnerableWithoutUpdate).toMatchObject([
      {
        latest: '1.1.0',
        reason: 'notOffered',
        advisoriesByVersion: { '2.0.0': [] },
        vulnerability: { fixedByLatest: false, notOfferedFix: { version: '2.0.0', clears: 1 } },
      },
    ])

    await run({ dependencies: { hole: '^1.0.0' } }, { apply: true, target: 'latest' })
    expect(JSON.parse(read('package.json')).dependencies).toEqual({ hole: '^1.1.0' })
    const agent = await run({ dependencies: { hole: '^1.0.0' } }, { agent: true })
    expect(agent.stdout).toContain(
      "2.0.0 fixes it, but inup does not offer it, because it is above the registry's latest tag (1.1.0)"
    )
  }, 30_000)

  it.each([
    // The newest one has another hole, or is further away than need be.
    ['backport', '1.1.1', "above the registry's latest tag (1.1.0)"],
    ['patched', '1.1.1', "above the registry's latest tag (1.1.0)"],
    // Nobody hears of it otherwise.
    ['withdrawn', '1.1.0', "above the registry's latest tag (1.0.0) and deprecated"],
    // On offer is only the newest one.
    ['between', '1.1.0', 'not the newest version'],
  ])(
    'names the version of %s that has the fix: %s',
    async (name, fix, why) => {
      const manifest = { dependencies: { [name]: '^1.0.0' } }
      const { stdout } = await run(manifest, { check: true })
      expect(stdout).toContain(`[vuln: 1 high → fixed by ${fix}, which is ${why}]`)
      const agent = await run(manifest, { agent: true })
      expect(agent.stdout).toContain(
        `${fix} fixes it, but inup does not offer it, because it is ${why}`
      )

      const report = JSON.parse((await run(manifest, { json: true })).stdout)
      const [entry] = [...report.outdated, ...report.vulnerableWithoutUpdate]
      expect(entry.vulnerability).not.toHaveProperty('fixUnknown')
      expect(entry).toMatchObject({
        advisoriesByVersion: { [fix]: [] },
        vulnerability: { notOfferedFix: { version: fix, clears: 1 } },
      })
    },
    30_000
  )

  it.each([
    ['backport', '^1.1.0', '1.1.1', "above the registry's latest tag (1.1.0)"],
    ['patched', '^1.1.0', '1.1.1', "above the registry's latest tag (1.1.0)"],
    ['withdrawn', '^1.0.0', '1.1.0', "above the registry's latest tag (1.0.0) and deprecated"],
    // From here on it would be a step back.
    ['between', '^1.2.0', undefined, ''],
  ])(
    'writes %s %s, and says on stderr or in the report that %s has the fix',
    async (name, range, fix, why) => {
      const { stdout, stderr } = await run(
        { dependencies: { [name]: '^1.0.0' } },
        { apply: true, target: 'latest' }
      )
      expect(JSON.parse(read('package.json')).dependencies).toEqual({ [name]: range })
      const lines = `${stdout}\n${stderr}`.split('\n').filter((line) => line.includes('[vuln'))
      expect(lines).toEqual(
        fix ? [`  ${name}  ${range}  [vuln: 1 high → fixed by ${fix}, which is ${why}]`] : []
      )
    },
    30_000
  )

  it('says of a fix outside the range that a deprecated version in it is one too', async () => {
    const dependencies = { retracted: '^1.0.0' }
    const { stdout } = await run({ dependencies }, { check: true })
    expect(stdout).toContain(
      'retracted  ^1.0.0 → 2.0.0  [dependencies] (major)  [vuln: 1 high → fixed by latest, and by 1.0.1, which is deprecated]'
    )
    const agent = await run({ dependencies }, { agent: true })
    expect(agent.stdout).toContain('## Vulnerable: a breaking update fixes it\n')
    expect(agent.stdout).toContain(
      '- retracted ^1.0.0 → 2.0.0: high, 1 advisory; 1.0.1 fixes it too, but inup does not offer it, because it is deprecated\n'
    )
    const [entry] = JSON.parse((await run({ dependencies }, { json: true })).stdout).outdated
    expect(entry).toMatchObject({
      advisoriesByVersion: { '1.0.1': [], '2.0.0': [] },
      notOffered: [{ version: '1.0.1', reason: 'deprecated' }],
      vulnerability: { fixedByRange: false, fixedByLatest: true },
    })

    // Both of these start above it.
    for (const range of ['1.0.1', '^1.0.1']) {
      const fixed = await run({ dependencies: { retracted: range } }, { check: true })
      expect(fixed.stdout).not.toContain('vuln')
    }
  }, 30_000)

  it('says that nothing fixes a hole only when that is true for every version', async () => {
    const manifest = { dependencies: { hopeless: '^1.0.0' } }
    const { stdout } = await run(manifest, { check: true })
    expect(stdout).toContain('hopeless  ^1.0.0  [vuln: 1 high → not fixed by any newer version]')
    const agent = await run(manifest, { agent: true })
    expect(agent.stdout).toContain('no newer version fixes it')
    expect(agent.stdout).not.toContain('there is no newer version')
  }, 30_000)

  it('does not know of a fix when only the question about the other versions fails', async () => {
    const manifest = { dependencies: { between: '^1.0.0' } }
    const failing = async (flags: Record<string, unknown>) => {
      registry.auditStatus = 503
      // The version in use, and those on offer.
      registry.auditsAnswered = 2
      try {
        return await run(manifest, flags)
      } finally {
        registry.auditStatus = 200
        registry.auditsAnswered = 0
      }
    }
    const { stdout, stderr } = await failing({ check: true })
    expect(stdout).toContain('[vuln: 1 high → not checked whether an upgrade fixes it]')
    expect(stderr).toContain(
      'Warning: the installed and the newer versions could not be checked for vulnerabilities at'
    )

    const agent = (await failing({ agent: true })).stdout
    expect(agent).toContain('## Vulnerable: whether an update fixes it was not checked\n')
    expect(agent).toContain(
      '- between ^1.0.0 → 1.2.0: high, 1 advisory; 1.2.0 does not fix everything\n'
    )
    expect(agent).toContain(
      '- Vulnerabilities of the installed and the newer versions unknown, the advisory request failed: between'
    )
    expect(agent).not.toContain('no update fixes')

    const [entry] = JSON.parse((await failing({ json: true })).stdout).outdated
    expect(entry.vulnerability).toMatchObject({ fixUnknown: true, fixedByLatest: false })
    expect(entry.vulnerability).not.toHaveProperty('notOfferedFix')
    expect(entry.advisoriesByVersion).toMatchObject({ '1.2.0': [{ title: 'between' }] })
    expect(entry.advisoriesByVersion).not.toHaveProperty('1.1.0')
  }, 30_000)

  it('says of a fix that ignoreMajor would hold it back too', async () => {
    const ignoring = { 'inup.config.json': '{ "ignoreMajor": ["steps"] }' }
    const manifest = { dependencies: { steps: '^1.0.0' } }
    const { stdout } = await run(manifest, { check: true }, ignoring)
    expect(stdout).toContain(
      'steps  ^1.0.0  [vuln: 1 high → fixed by 2.0.0, which is not the newest version and held back by ignoreMajor]'
    )
    const { vulnerableWithoutUpdate } = JSON.parse(
      (await run(manifest, { json: true }, ignoring)).stdout
    )
    expect(vulnerableWithoutUpdate[0].vulnerability.notOfferedFix).toEqual({
      version: '2.0.0',
      reason: 'notNewest',
      majorIgnored: true,
      clears: 1,
    })
    const [plain] = JSON.parse(
      (await run(manifest, { json: true }, { 'inup.config.json': '{}' })).stdout
    ).outdated
    expect(plain.vulnerability.notOfferedFix).not.toHaveProperty('majorIgnored')
  }, 30_000)

  it('says of a fix above the tag that it is still inside the cooldown', async () => {
    const cooldown = { 'pnpm-workspace.yaml': 'minimumReleaseAge: 10080\n' }
    const { stdout } = await run({ dependencies: { hasty: '^1.0.0' } }, { check: true }, cooldown)
    expect(stdout).toContain(
      "fixed by 1.1.0, which is above the registry's latest tag (1.0.0) and still inside the cooldown]"
    )
    const { vulnerableWithoutUpdate } = JSON.parse(
      (await run({ dependencies: { hasty: '^1.0.0' } }, { json: true }, cooldown)).stdout
    )
    expect(vulnerableWithoutUpdate[0].vulnerability.notOfferedFix).toMatchObject({
      version: '1.1.0',
      inCooldown: true,
    })
    for (const exempt of ['hasty', 'hasty@1.1.0']) {
      const text = `${cooldown['pnpm-workspace.yaml']}minimumReleaseAgeExclude:\n  - ${exempt}\n`
      const files = { 'pnpm-workspace.yaml': text }
      const taken = await run({ dependencies: { hasty: '^1.0.0' } }, { check: true }, files)
      expect(taken.stdout).toContain("above the registry's latest tag (1.0.0)]")
    }
  }, 30_000)

  it('has the release notes up to the tag, with those of the deprecated versions on the way', async () => {
    const history = async (name: string, range: string) => {
      const flags = { json: true, changelog: true, audit: false, packages: [name] }
      const { stdout } = await run({ dependencies: { [name]: range } }, flags)
      return JSON.parse(stdout).changelogs[0]
    }
    expect(await history('accident', '^0.79.0')).toMatchObject({
      to: '0.89.1',
      breaking: ['0.89.1'],
      omitted: ['0.79.7', '0.89.1'],
    })
    expect(await history('lab', '^7.0.1-beta.25')).toMatchObject({
      to: '9.0.0-beta.11',
      omitted: ['9.0.0-beta.11'],
    })
    expect(await history('taken', '^1.0.0')).toMatchObject({
      to: '1.1.0',
      omitted: ['1.0.1', '1.0.2', '1.1.0'],
    })
  }, 30_000)
})

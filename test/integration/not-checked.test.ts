import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * What inup did not check is never "up to date": a catalog file that can't be used, a catalog
 * reference that leads nowhere, a range that isn't a single version, a folder that can't be listed.
 * The real CLI runs over a project on disk; only the registry lookups and the audit are stubbed.
 */

const mocks = vi.hoisted(() => ({
  fetchPackageVersions: vi.fn(),
  fetchVulnerabilities: vi.fn(),
  spawnSync: vi.fn(),
}))

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

vi.mock('../../src/features/audit/vulnerability-checker', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/features/audit/vulnerability-checker')>()
  return { ...actual, fetchVulnerabilities: mocks.fetchVulnerabilities }
})

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawnSync: mocks.spawnSync }
})

import { runCli } from '../../src/cli'

const NEWER = { latestVersion: '1.5.0', allVersions: ['1.5.0', '1.0.0'] }
const RANGE = 'not a single version, so inup leaves it as written'
const BROKEN_YAML = 'packages:\n  - packages/*\ncatalog:\n  a-dep: ^1.0.0\n b-dep: ^1.0.0\n'

let root: string
let asked: string[]
const originalExitCode = process.exitCode
// chmod takes nothing away from root, and Windows has no such bits.
const CANNOT_LOCK = process.platform === 'win32' || process.getuid?.() === 0

const at = (path: string) => join(root, path)
const read = (path: string) => readFileSync(at(path), 'utf-8')
function write(path: string, content: unknown) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), typeof content === 'string' ? content : `${JSON.stringify(content)}\n`)
}

async function inup(options: Record<string, unknown> = {}) {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  process.exitCode = 0
  await runCli({ dir: root, exclude: '', maxDepth: '10', native: false, ...options } as any)
  const text = (calls: unknown[][]) => calls.map(([line]) => String(line)).join('\n')
  const printed = {
    stdout: text(log.mock.calls),
    stderr: text([...warn.mock.calls, ...error.mock.calls]),
    exitCode: process.exitCode,
  }
  for (const spy of [log, warn, error]) spy.mockRestore()
  return printed
}
const report = async (options: Record<string, unknown> = {}) => {
  const run = await inup({ json: true, ...options })
  return { ...run, report: JSON.parse(run.stdout) }
}

beforeEach(() => {
  vi.clearAllMocks()
  asked = []
  root = mkdtempSync(join(tmpdir(), 'inup-unchecked-'))
  write('package-lock.json', '{}\n')
  mocks.fetchVulnerabilities.mockResolvedValue(new Map())
  mocks.spawnSync.mockReturnValue({ status: 0 })
  mocks.fetchPackageVersions.mockImplementation(
    async (names: string[], opts: { onPackageReady?: (result: unknown) => void }) => {
      asked.push(...names)
      for (const name of names) opts.onPackageReady?.({ packageName: name, data: NEWER })
    }
  )
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  process.exitCode = originalExitCode
  vi.restoreAllMocks()
})

describe('a pnpm-workspace.yaml that cannot be used', () => {
  beforeEach(() => {
    write('package.json', { name: 'r', dependencies: { 'a-dep': 'catalog:' } })
    write('packages/m/package.json', { name: 'm', dependencies: { 'b-dep': 'catalog:' } })
  })

  const unusable: Array<[string, string, string]> = [
    ['is not valid YAML', BROKEN_YAML, 'line 5 is not valid YAML'],
    [
      'has the default catalog twice',
      'catalog:\n  a-dep: ^1.0.0\ncatalogs:\n  default:\n    b-dep: ^1.0.0\n',
      'it has the default catalog twice: catalog and catalogs.default',
    ],
    ['is UTF-16', '\uFEFFc\0a\0t\0', 'it is not UTF-8 text'],
  ]

  it.each(unusable)('is named when it %s', async (_name, yaml, reason) => {
    write('pnpm-workspace.yaml', yaml)

    const run = await report({ check: true })

    expect(run.report.unreadable).toEqual([{ packageJsonPath: at('pnpm-workspace.yaml'), reason }])
    expect(run.report.summary).toMatchObject({ total: 0, unreadable: 1, skipped: 2 })
    expect(run.report.skipped.map(({ name, reason }: any) => [name, reason])).toEqual([
      ['a-dep', 'pnpm-workspace.yaml could not be read'],
      ['b-dep', 'pnpm-workspace.yaml could not be read'],
    ])
    expect(run.stderr).toContain(
      `1 file(s) could not be read, so their dependencies were not checked:\n   - pnpm-workspace.yaml: ${reason}`
    )
    expect(run.stderr).toContain('--check exits 2, because 1 file(s) could not be read.')
    expect(run.stderr).not.toContain('"exclude"')
    expect(run.exitCode).toBe(2)
  })

  it('is no "up to date" in the plain and the agent report', async () => {
    write('pnpm-workspace.yaml', BROKEN_YAML)

    const plain = await inup({ check: true })
    const agent = await inup({ agent: true })

    expect(plain.stdout).toBe(
      'No updates found, but 2 dependencies were not checked and 1 file(s) could not be read.'
    )
    expect(plain.exitCode).toBe(2)
    expect(agent.stdout).toContain(
      'updates unknown, 2 dependencies were not checked and 1 file could not be read.'
    )
    expect(agent.stdout).toContain(
      '- pnpm-workspace.yaml could not be read: `line 5 is not valid YAML`'
    )
    expect(agent.stdout).toContain('Fix each file that could not be read')
  })

  it.skipIf(CANNOT_LOCK)('is named when it may not be read', async () => {
    write('pnpm-workspace.yaml', 'catalog:\n  a-dep: ^1.0.0\n')
    chmodSync(at('pnpm-workspace.yaml'), 0o000)

    const run = await report({ check: true })

    expect(run.report.unreadable).toEqual([
      { packageJsonPath: at('pnpm-workspace.yaml'), reason: 'EACCES' },
    ])
    expect(run.exitCode).toBe(2)
  })

  it('leaves --apply to write the rest, and the broken file byte for byte', async () => {
    write('pnpm-workspace.yaml', BROKEN_YAML)
    write('package.json', { name: 'r', dependencies: { 'a-dep': 'catalog:', plain: '^1.0.0' } })
    // The npm config of a broken workspace file is unknown, so no name would be looked up.
    write('.npmrc', 'registry=https://registry.npmjs.org/\n')

    const run = await report({ apply: true, packageManager: 'npm' })

    expect(read('pnpm-workspace.yaml')).toBe(BROKEN_YAML)
    expect(run.report.summary.unreadable).toBe(1)
    expect(run.exitCode).toBe(0)
  })

  it('stays quiet when nothing refers to a catalog', async () => {
    write('package.json', { name: 'r', dependencies: {} })
    write('packages/m/package.json', { name: 'm' })
    write('pnpm-workspace.yaml', BROKEN_YAML)

    const run = await report({ check: true })

    expect(run.report.unreadable).toEqual([])
    expect(run.report.skipped).toEqual([])
    expect(run.exitCode).toBe(0)
  })

  it('stays quiet about a valid file without catalogs and without references', async () => {
    write('package.json', { name: 'r', dependencies: {} })
    write('packages/m/package.json', { name: 'm' })
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')

    const run = await inup({ check: true })

    expect(run.stdout).toBe('All dependencies are up to date — no upgrades needed.')
    expect(run.stderr).toBe('')
    expect(run.exitCode).toBe(0)
  })
})

describe('a catalog reference that leads nowhere', () => {
  const skipped = async () => {
    const run = await report({ check: true })
    expect(run.exitCode).toBe(0)
    expect(run.report.unreadable).toEqual([])
    return run.report.skipped.map(({ name, current, reason }: any) => [name, current, reason])
  }

  it('is listed without a pnpm-workspace.yaml', async () => {
    write('package.json', { name: 'r', dependencies: { 'a-dep': 'catalog:' } })

    expect(await skipped()).toEqual([
      [
        'a-dep',
        'catalog:',
        'there is no pnpm-workspace.yaml, the only place inup reads catalogs from',
      ],
    ])
    expect(asked).toEqual([])
  })

  it('is listed for a missing entry and a missing catalog', async () => {
    write('package.json', {
      name: 'r',
      dependencies: { 'a-dep': 'catalog:', 'b-dep': 'catalog:old' },
    })
    write('pnpm-workspace.yaml', 'catalog:\n  other: ^1.0.0\n')

    expect(await skipped()).toEqual([
      ['a-dep', 'catalog:', 'no entry in the catalog "default" of pnpm-workspace.yaml'],
      ['b-dep', 'catalog:old', 'no entry in the catalog "old" of pnpm-workspace.yaml'],
    ])
  })

  it('is said in one warning, and nothing is "up to date"', async () => {
    write('package.json', { name: 'r', dependencies: { 'a-dep': 'catalog:' } })
    write('pnpm-workspace.yaml', 'packages:\n  - .\n')

    const run = await inup()

    expect(run.stdout).toBe('No updates found, but 1 dependency was not checked.')
    expect(run.stderr).toContain(
      '1 dependency was not checked for updates:\n   - no entry in the catalog "default" of pnpm-workspace.yaml: a-dep catalog:'
    )
  })
})

describe('a range that is not a single version', () => {
  const ranges = {
    partial: '^1.2',
    major: '1',
    x: '1.x',
    either: '^1.0.0 || ^2.0.0',
    between: '>=1.0.0 <2.0.0',
    hyphen: '1.0.0 - 2.0.0',
    above: '>1.0.0',
    below: '<2.0.0',
  }
  const nothingToCheck = {
    ws: 'workspace:*',
    file: 'file:../lib',
    link: 'link:../lib',
    alias: 'npm:other@^1',
    git: 'github:someone/repo',
    short: 'someone/repo#v1.0.0',
    url: 'https://example.com/x.tgz',
    tag: 'latest',
    any: '*',
    empty: '',
    text: 'not a version',
  }

  it('is listed, and no other specifier is', async () => {
    const manifest = `${JSON.stringify({ name: 'r', dependencies: { ...ranges, ...nothingToCheck } }, null, 2)}\n`
    write('package.json', manifest)

    const run = await report({ apply: true })

    expect(run.report.skipped).toEqual(
      Object.entries(ranges)
        .sort(([a], [b]) => a.localeCompare(b, 'en'))
        .map(([name, current]) => ({
          name,
          current,
          type: 'dependencies',
          packageJsonPath: at('package.json'),
          reason: RANGE,
        }))
    )
    expect(run.report.summary).toMatchObject({ total: 0, outdated: 0, skipped: 8 })
    expect(asked).toEqual([])
    expect(read('package.json')).toBe(manifest)
    expect(run.exitCode).toBe(0)
  })

  it('is listed beside real updates, and --check still exits 1 for those', async () => {
    write('package.json', { name: 'r', dependencies: { x: '1.x', stale: '^1.0.0' } })

    const run = await inup({ check: true })
    const agent = await inup({ agent: true })

    expect(run.stdout).toContain('stale  ^1.0.0 → 1.5.0')
    expect(run.stderr).toContain(`- ${RANGE}: x 1.x`)
    expect(run.exitCode).toBe(1)
    expect(agent.stdout).toContain('1 dependency was not checked')
    expect(agent.stdout).toContain(`## Not checked\n\n- Updates unknown, \`${RANGE}\`: x`)
  })

  it('is listed once for each place, lowest specifier first, in a catalog once', async () => {
    write('package.json', { name: 'r', dependencies: { x: '1.x', c: 'catalog:' } })
    write('packages/m/package.json', {
      name: 'm',
      devDependencies: { x: '1.x', c: 'catalog:' },
      peerDependencies: { x: '^1.0 || ^2' },
    })
    write('pnpm-workspace.yaml', 'catalog:\n  c: ^1\n')

    const run = await report()

    expect(
      run.report.skipped.map(({ name, current, type, catalog, packageJsonPath }: any) => [
        name,
        current,
        type,
        catalog,
        packageJsonPath,
      ])
    ).toEqual([
      ['c', '^1', 'dependencies', 'default', at('pnpm-workspace.yaml')],
      ['x', '1.x', 'dependencies', undefined, at('package.json')],
      ['x', '1.x', 'devDependencies', undefined, at('packages/m/package.json')],
      ['x', '^1.0 || ^2', 'peerDependencies', undefined, at('packages/m/package.json')],
    ])
  })

  it('is listed for each member that declares it the same way, by path', async () => {
    write('package.json', { name: 'r', private: true, workspaces: ['packages/*'] })
    write('packages/b/package.json', { name: 'b', dependencies: { x: '1.x' } })
    write('packages/a/package.json', { name: 'a', dependencies: { x: '1.x', c: 'catalog:' } })

    const run = await report()
    const agent = await inup({ agent: true })

    expect(
      run.report.skipped.map(({ name, packageJsonPath }: any) => [name, packageJsonPath])
    ).toEqual([
      ['c', at('packages/a/package.json')],
      ['x', at('packages/a/package.json')],
      ['x', at('packages/b/package.json')],
    ])
    // One line for each reason.
    expect(agent.stdout).toContain(
      '- Updates unknown, `there is no pnpm-workspace.yaml, the only place inup reads catalogs from`: c `catalog:`'
    )
    expect(agent.stdout).toContain(`- Updates unknown, \`${RANGE}\`: x 1.x`)
  })

  it('is not listed for a package that the run leaves out', async () => {
    write('package.json', { name: 'r', dependencies: { x: '1.x', y: '1.x', z: 'catalog:' } })

    const only = await report({ packages: ['y'] })
    const ignored = await report({ ignore: 'x,z' })

    expect(only.report.skipped.map(({ name }: any) => name)).toEqual(['y'])
    expect(only.stderr).not.toContain('no dependency matches')
    expect(ignored.report.skipped.map(({ name }: any) => name)).toEqual(['y'])
  })

  it('is not listed for a linked package of the workspace', async () => {
    write('package.json', { name: 'r', private: true, workspaces: ['packages/*'] })
    write('packages/lib/package.json', { name: 'lib', version: '1.2.0' })
    write('packages/app/package.json', { name: 'app', dependencies: { lib: '1.x' } })

    const run = await report()

    expect(run.report.skipped).toEqual([])
  })
})

describe('what the terminal says about them', () => {
  it('is one line for each reason, with at most five names, each once', async () => {
    const ranges = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => [name, '1.x'])
    )
    write('package.json', { name: 'r', private: true, workspaces: ['packages/*'] })
    write('packages/m/package.json', { name: 'm', dependencies: { ...ranges, h: 'catalog:' } })
    write('packages/n/package.json', { name: 'n', dependencies: { a: '1.x', h: 'catalog:' } })

    const run = await inup({ check: true })
    const agent = await inup({ agent: true })

    expect(run.stderr).toBe(
      [
        '⚠️  8 dependencies were not checked for updates:',
        `   - ${RANGE}: a 1.x, b 1.x, c 1.x, d 1.x, e 1.x and 2 more, --json lists all`,
        '   - there is no pnpm-workspace.yaml, the only place inup reads catalogs from: h catalog:',
      ].join('\n')
    )
    expect(run.stdout).toBe('No updates found, but 8 dependencies were not checked.')
    expect(agent.stdout).toContain('updates unknown, 8 dependencies were not checked.')
    expect((await report()).report.summary.skipped).toBe(10)
  })
})

describe('a range under peerDependencies', () => {
  const peers = { react: '^17 || ^18', vue: '3.x' }
  const listed = [
    ['react', '^17 || ^18', 'peerDependencies'],
    ['vue', '3.x', 'peerDependencies'],
  ]

  it('is no warning, and everything else is up to date', async () => {
    write('package.json', { name: 'lib', peerDependencies: peers })

    const run = await inup({ check: true })

    expect(run.stdout).toBe('All dependencies are up to date — no upgrades needed.')
    expect(run.stderr).toBe('')
    expect(run.exitCode).toBe(0)
  })

  it('is listed in --json', async () => {
    write('package.json', { name: 'lib', peerDependencies: peers })

    const run = await report()

    expect(run.stderr).toBe('')
    expect(run.report.summary.skipped).toBe(2)
    expect(run.report.skipped.map(({ name, current, type }: any) => [name, current, type])).toEqual(
      listed
    )
  })

  it('is one line under "Not checked" for an agent', async () => {
    write('package.json', { name: 'lib', peerDependencies: peers })

    const run = await inup({ agent: true })

    expect(run.stdout).toBe(
      [
        '# inup report',
        '',
        'Scanned 0 declared dependencies: no updates.',
        '',
        '## Not checked',
        '',
        '- Peer ranges, which say what the package works with and are left as written: react ^17 || ^18, vue 3.x',
      ].join('\n')
    )
  })

  it('stays quiet as an entry of a catalog that only peers refer to', async () => {
    write('package.json', { name: 'lib', peerDependencies: { react: 'catalog:' } })
    write('pnpm-workspace.yaml', 'catalog:\n  react: ^17 || ^18\n')

    const run = await inup({ check: true })

    expect(run.stderr).toBe('')
  })

  it('is a warning as an entry that is also installed', async () => {
    write('package.json', {
      name: 'lib',
      peerDependencies: { react: 'catalog:' },
      devDependencies: { react: 'catalog:' },
    })
    write('pnpm-workspace.yaml', 'catalog:\n  react: ^17 || ^18\n')

    const run = await inup({ check: true })

    expect(run.stderr).toContain('1 dependency was not checked for updates:')
  })

  it('is a warning as a catalog reference that leads nowhere', async () => {
    write('package.json', { name: 'lib', peerDependencies: { react: 'catalog:' } })

    const run = await inup({ check: true })

    expect(run.stdout).toBe('No updates found, but 1 dependency was not checked.')
    expect(run.stderr).toContain('1 dependency was not checked for updates:')
  })
})

describe('a range that no workspace package of that name fits', () => {
  it('is not said to come from the registry, which was not asked', async () => {
    write('package.json', { name: 'r', private: true, workspaces: ['packages/*'] })
    write('packages/ui/package.json', { name: 'lib', version: '2.0.0' })
    write('packages/app/package.json', { name: 'app', dependencies: { lib: '1.x' } })

    const run = await inup({ check: true })

    expect(run.stderr).toBe(`⚠️  1 dependency was not checked for updates:\n   - ${RANGE}: lib 1.x`)
  })
})

describe('a workspace package of that name that is private and not linked', () => {
  const NOT_SENT = 'packages/ui is 1.0.0 and private, and is not linked here'
  const setups: Array<[string, () => void]> = [
    [
      'pnpm',
      () => {
        write('package.json', { name: 'r', private: true, packageManager: 'pnpm@10.0.0' })
        write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
      },
    ],
    [
      'no packageManager and no lockfile',
      () => write('package.json', { name: 'r', private: true }),
    ],
  ]
  const member = (dependencies: Record<string, unknown>) => {
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n')
    write('packages/ui/package.json', { name: '@acme/ui', private: true, version: '1.0.0' })
    write('packages/a/package.json', { name: 'a', ...dependencies })
  }

  beforeEach(() => {
    rmSync(at('package-lock.json'))
  })

  describe.each(setups)('with %s', (_, setup) => {
    beforeEach(setup)

    it.each(['1.x', '^1'])('lists the range %s as not checked', async (range) => {
      member({ dependencies: { '@acme/ui': range } })

      const run = await report({ check: true })
      const plain = await inup({ check: true })
      const agent = await inup({ agent: true })

      expect(
        run.report.skipped.map(({ name, current, reason }: any) => [name, current, reason])
      ).toEqual([['@acme/ui', range, RANGE]])
      expect(plain.stdout).toBe('No updates found, but 1 dependency was not checked.')
      expect(plain.stderr).toContain(
        '1 dependency(ies) on a package of this workspace were not looked up'
      )
      expect(plain.exitCode).toBe(0)
      expect(agent.stdout).toContain('updates unknown, 1 dependency was not checked.')
      expect(agent.stdout).toContain(`## Not checked\n\n- Updates unknown, \`${RANGE}\`: @acme/ui`)
      expect(asked).toEqual([])
    })

    // A plain version there is one inup would look up, so --check could not finish.
    it('counts a plain version as a lookup that did not happen', async () => {
      member({ dependencies: { '@acme/ui': '^1.0.0' } })

      const run = await report({ check: true })

      expect(run.report.summary).toMatchObject({ failed: 1, skipped: 0 })
      expect(run.exitCode).toBe(2)
    })

    it('says nothing in the terminal about such a range under peerDependencies', async () => {
      member({ peerDependencies: { '@acme/ui': '^1 || ^2' } })

      const plain = await inup({ check: true })
      const run = await report()

      expect(plain.stderr).not.toContain('@acme/ui')
      expect(plain.stdout).toBe('All dependencies are up to date — no upgrades needed.')
      expect(run.report.skipped.map(({ name, type }: any) => [name, type])).toEqual([
        ['@acme/ui', 'peerDependencies'],
      ])
    })
  })

  it('says why on stderr', async () => {
    setups[0][1]()
    member({ dependencies: { '@acme/ui': '1.x' } })

    const run = await inup({ check: true })

    expect(run.stderr).toContain(NOT_SENT)
  })
})

describe.skipIf(CANNOT_LOCK)('a folder that cannot be opened', () => {
  beforeEach(() => {
    write('package.json', { name: 'r', workspaces: ['packages/*'] })
    write('packages/a/package.json', { name: 'a', dependencies: { left: '^1.0.0' } })
    chmodSync(at('packages/a'), 0o000)
  })
  afterEach(() => {
    chmodSync(at('packages/a'), 0o755)
  })

  it('is named, and does not fail --check', async () => {
    const run = await report({ check: true })

    expect(run.report.unreadableFolders).toEqual([{ path: at('packages/a'), reason: 'EACCES' }])
    expect(run.report.summary).toMatchObject({ unreadableFolders: 1, unreadable: 0 })
    expect(run.stderr).toContain(
      '1 folder(s) could not be opened, so packages in them were not checked:\n   - packages/a: EACCES'
    )
    expect(run.exitCode).toBe(0)
  })

  it('is no "up to date" in the plain and the agent report', async () => {
    const plain = await inup({ check: true })
    const agent = await inup({ agent: true })

    expect(plain.stdout).toBe('No updates found, but 1 folder(s) could not be opened.')
    expect(plain.exitCode).toBe(0)
    expect(agent.stdout).toContain('no updates found, but 1 folder could not be opened.')
    expect(agent.stdout).toContain('- packages/a could not be opened: EACCES')
  })

  it('counts more than one', async () => {
    mkdirSync(at('packages/b'))
    chmodSync(at('packages/b'), 0o000)
    try {
      const agent = await inup({ agent: true })

      expect(agent.stdout).toContain('2 folders could not be opened.')
    } finally {
      chmodSync(at('packages/b'), 0o755)
    }
  })

  it('is named by a dot when it is the one inup runs in', async () => {
    // Its package.json can still be read by name.
    chmodSync(root, 0o311)
    try {
      const run = await inup({ check: true })
      const agent = await inup({ agent: true })

      expect(run.stderr).toContain('\n   - .: EACCES')
      expect(agent.stdout).toContain('- . could not be opened: EACCES')
    } finally {
      chmodSync(root, 0o755)
    }
  })

  it('is not named when the config excludes it', async () => {
    const run = await report({ exclude: '^packages/a' })

    expect(run.report.unreadableFolders).toEqual([])
  })
})

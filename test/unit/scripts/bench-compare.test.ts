import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  auditFailed,
  benchmark,
  compareReleases,
  countManifests,
  FIXTURES,
  inspectFixture,
  installRelease,
  inupCore,
  parseAgainst,
  pickerEnv,
  quote,
  readArgs,
  resetBoxCommand,
  sandboxEnv,
  shellCommand,
  summarize,
  TOOLS,
  timeInTurns,
  timePicker,
  timePickers,
} from '../../../scripts/bench-compare.mjs'

const tool = (id: string) => {
  const found = TOOLS.find((candidate: { id: string }) => candidate.id === id)
  if (!found) throw new Error(`no tool ${id}`)
  return found
}

const single = { pm: 'npm', workspaces: false }
const npmWorkspace = { pm: 'npm', workspaces: true }
const pnpmWorkspace = { pm: 'pnpm', workspaces: true }
const bunWorkspace = { pm: 'bun', workspaces: true }
const yarnWorkspace = { pm: 'yarn', workspaces: true }

describe('inupCore', () => {
  it('reports the core a checkout loads, as a headless run would, without downloading', () => {
    const root = mkdtempSync(join(tmpdir(), 'inup-bench-core-'))
    try {
      mkdirSync(join(root, 'dist', 'shared', 'registry'), { recursive: true })
      writeFileSync(
        join(root, 'dist', 'shared', 'registry', 'rust-core.js'),
        `let options
exports.configureNativeCore = (value) => { options = value }
exports.activeCore = () => (options.enabled && options.download === false ? 'native' : 'unexpected')`
      )
      expect(inupCore(root)).toBe('native')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('FIXTURES', () => {
  it('pins every repository to a full commit', () => {
    for (const fixture of FIXTURES) {
      expect(fixture.sha).toMatch(/^[0-9a-f]{40}$/)
      expect(fixture.repo).toMatch(/^[\w.-]+\/[\w.-]+$/)
    }
    expect(new Set(FIXTURES.map((fixture: { id: string }) => fixture.id)).size).toBe(
      FIXTURES.length
    )
  })
})

describe('TOOLS', () => {
  it('asks every tool for every update, workspaces included, without writing', () => {
    // The other tools don't check for vulnerabilities, so inup skips its check too.
    expect(tool('inup').args(pnpmWorkspace)).toEqual(['--json', '--no-audit'])
    expect(tool('ncu').args(single)).toEqual(['--jsonUpgraded'])
    expect(tool('ncu').args(pnpmWorkspace)).toEqual(['--jsonUpgraded', '--workspaces'])
    expect(tool('taze').args(single)).toEqual([
      'major',
      '--include-locked',
      '--no-github-actions',
      '--no-node-version',
      '--json',
    ])
    expect(tool('taze').args(pnpmWorkspace)).toContain('--recursive')
    expect(tool('syncpack').args(pnpmWorkspace)).toEqual(['update', '--check'])
    expect(tool('npm-check').args(single)).toEqual(['--skip-unused'])
    for (const { args } of TOOLS) {
      for (const flag of ['-u', '--upgrade', '-w', '--write', '--install', '--update']) {
        expect(args(pnpmWorkspace)).not.toContain(flag)
      }
    }
  })

  it("runs the fixture's own package manager", () => {
    const pm = tool('pm')
    expect(pm.name(single)).toBe('npm outdated')
    expect(pm.args(single)).toEqual(['outdated', '--json'])
    expect(pm.args(npmWorkspace)).toEqual([
      'outdated',
      '--workspaces',
      '--include-workspace-root',
      '--json',
    ])
    expect(pm.name(pnpmWorkspace)).toBe('pnpm outdated')
    expect(pm.args(pnpmWorkspace)).toEqual(['outdated', '--recursive', '--format', 'json'])
    expect(pm.name(bunWorkspace)).toBe('bun outdated')
    expect(pm.args(bunWorkspace)).toEqual(['outdated', '--recursive'])
    expect(pm.args({ pm: 'bun', workspaces: false })).toEqual(['outdated'])
    expect(pm.unsupported(bunWorkspace)).toBeNull()
  })

  it('has no package-manager row for Yarn 2+, whose only update list is its picker', () => {
    expect(tool('pm').name(yarnWorkspace)).toBe('yarn upgrade-interactive')
    expect(tool('pm').unsupported(yarnWorkspace)).toMatch(/interactive picker/)
  })

  it('skips npm-check on workspaces only', () => {
    expect(tool('npm-check').unsupported(single)).toBeNull()
    expect(tool('npm-check').unsupported(pnpmWorkspace)).toBe('no workspace support')
  })

  it('accepts exit code 1 only from the tools that use it for "found updates"', () => {
    const failing = TOOLS.filter(
      (candidate: { failsWhenOutdated?: boolean }) => candidate.failsWhenOutdated
    )
    expect(failing.map((candidate: { id: string }) => candidate.id)).toEqual([
      'syncpack',
      'npm-check',
      'pm',
    ])
  })

  const out = (stdout: string) => ({ stdout, stderr: '' })

  it('counts the updates in each report', () => {
    expect(tool('inup').count(out(JSON.stringify({ summary: { outdated: 22 } })))).toBe(22)
    expect(tool('ncu').count(out(JSON.stringify({ a: '^2.0.0', b: '^3.0.0' })))).toBe(2)
    expect(
      tool('ncu').count(
        out(
          JSON.stringify({
            'package.json': { a: '^2.0.0' },
            'packages/x/package.json': { a: '^2.0.0', b: '1.0.0' },
          })
        )
      )
    ).toBe(3)
    expect(
      tool('taze').count(
        out(
          JSON.stringify({
            packages: [
              { resolved: [{ update: true }, { update: false }] },
              { resolved: [{ update: true }] },
            ],
          })
        )
      )
    ).toBe(2)
    expect(tool('npm-check').count(out('table'))).toBeNull()
    // npm lists a package once, or once per workspace as an array; pnpm keys by package.
    expect(tool('pm').count(out(JSON.stringify({ a: {}, b: [{}, {}] })), single)).toBe(3)
  })

  it('counts the lines syncpack writes to stderr', () => {
    const stderr = [
      '= Catalog Definitions ==========================================',
      '   1x @babel/parser ^7.29.9 (~1mo) → ^8.0.7 (~14d)',
      '= Default Version Group ========================================',
      '   3x react ^18.3.1 (~1.9y) → ^19.2.0 (~3mo)',
      '',
    ].join('\n')
    expect(tool('syncpack').count({ stdout: '', stderr })).toBe(2)
  })

  it("counts the rows of bun's table", () => {
    const stdout = [
      'bun outdated v1.3.5 (1e86cebd)',
      '|----------------------------------------------|',
      '| Package           | Current | Update | Latest | Workspace |',
      '|----------------------------------------------|',
      '| @types/nodemailer | 8.0.1   | 8.0.2  | 8.0.2  | vendure   |',
      '|----------------------------------------------|',
      '| typescript (dev)  | 5.9.3   | 5.9.3  | 6.0.3  | core      |',
      '|----------------------------------------------|',
    ].join('\n')
    expect(tool('pm').count(out(stdout), bunWorkspace)).toBe(2)
    expect(tool('pm').count(out('bun outdated v1.3.5\n'), bunWorkspace)).toBe(0)
  })

  it('fails loudly on output it cannot read', () => {
    expect(() => tool('inup').count(out('Error: something broke'))).toThrow()
    expect(() => tool('taze').count(out('{}'))).toThrow()
  })
})

describe('pickers', () => {
  const picker = (id: string) => tool(id).picker
  const npmSingle = { pm: 'npm', workspaces: false }

  it('opens each interactive list, every update included', () => {
    expect(picker('inup').args(pnpmWorkspace)).toEqual(['--no-audit'])
    expect(picker('ncu').args(single)).toEqual(['--interactive'])
    expect(picker('taze').args(pnpmWorkspace)).toEqual([
      'major',
      '--interactive',
      '--recursive',
      '--include-locked',
      '--no-github-actions',
      '--no-node-version',
    ])
    expect(picker('syncpack').args(pnpmWorkspace)).toEqual(['update', '--interactive'])
    expect(picker('npm-check').args(single)).toEqual(['--update', '--skip-unused'])
  })

  it("opens the package manager's own picker", () => {
    const pm = picker('pm')
    expect(pm.name(yarnWorkspace)).toBe('yarn upgrade-interactive')
    expect(pm.args(yarnWorkspace)).toEqual(['upgrade-interactive'])
    expect(pm.name(pnpmWorkspace)).toBe('pnpm update -i')
    expect(pm.args(pnpmWorkspace)).toEqual(['update', '--interactive', '--latest', '--recursive'])
    expect(pm.args(bunWorkspace)).toEqual(['update', '--interactive', '--recursive'])
    expect(pm.unsupported(npmSingle)).toBe('npm has no interactive update')
    expect(pm.unsupported(yarnWorkspace)).toBeNull()
  })

  it('skips pickers that cannot show a whole workspace at once', () => {
    expect(picker('ncu').unsupported(pnpmWorkspace)).toBe('asks about one package.json at a time')
    expect(picker('ncu').unsupported(single)).toBeNull()
    expect(picker('npm-check').unsupported(pnpmWorkspace)).toBe('no workspace support')
  })

  it('runs them sandboxed, in a color terminal, outside CI', () => {
    const env = pickerEnv('/box', {
      PATH: '/bin',
      CI: 'true',
      GITHUB_ACTIONS: 'true',
      CONTINUOUS_INTEGRATION: '1',
    })
    expect(env).toMatchObject({ PATH: '/bin', HOME: '/box', TERM: 'xterm-256color' })
    expect(env).not.toHaveProperty('CI')
    expect(env).not.toHaveProperty('GITHUB_ACTIONS')
    expect(env).not.toHaveProperty('CONTINUOUS_INTEGRATION')
  })
})

describe('summarize', () => {
  it('reports what hyperfine reports', () => {
    expect(summarize([3, 1, 2])).toEqual({
      median: 2,
      mean: 2,
      stddev: 1,
      min: 1,
      max: 3,
      times: [3, 1, 2],
    })
    expect(summarize([4, 1, 2, 3]).median).toBe(2.5)
    expect(summarize([5]).stddev).toBe(0)
  })
})

describe.skipIf(process.platform === 'win32')('timePicker', () => {
  let box = ''
  afterEach(() => rmSync(box, { recursive: true, force: true }))
  const start = (script: string, options: { idleMs?: number; limitMs?: number } = {}) => {
    box = mkdtempSync(join(tmpdir(), 'inup-bench-picker-'))
    return timePicker(['sh', '-c', script], { cwd: box, box, idleMs: 300, ...options })
  }

  it('times a picker until it goes quiet, in a terminal', async () => {
    const seconds = await start('[ -t 1 ] && printf ready; sleep 30')
    expect(seconds).toBeGreaterThanOrEqual(0)
    expect(seconds).toBeLessThan(2)
  })

  it('counts cache writes after the last thing drawn', async () => {
    const seconds = await start('printf ready; sleep 0.5; touch "$HOME/fetched"; sleep 30', {
      idleMs: 1000,
    })
    expect(seconds).toBeGreaterThanOrEqual(0.45)
  })

  it('stops the picker once timed', async () => {
    await start('echo $$ > "$HOME/pid"; printf ready; sleep 30')
    const pid = Number(readFileSync(join(box, 'pid'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
  })

  it('fails a picker that exits instead of waiting', async () => {
    await expect(start('printf oops; exit 3')).rejects.toThrow('exited (3) instead of waiting')
  })

  it('fails a picker that draws nothing', async () => {
    await expect(start('sleep 30', { limitMs: 800 })).rejects.toThrow('drew nothing in 0.8 s')
  })

  // On a slow machine python and the terminal can take longer to start than the idle window.
  it('waits for the first thing drawn, however long the start takes', async () => {
    const seconds = await start('sleep 0.6; printf ready; sleep 30', { idleMs: 200 })
    expect(seconds).toBeGreaterThanOrEqual(0.6)
  })

  it('fails a picker that never goes quiet', async () => {
    await expect(
      start('while true; do printf x; sleep 0.05; done', { limitMs: 800 })
    ).rejects.toThrow('still busy')
  })

  // Without a pause there is always something left to read, and macOS keeps the picker until then.
  it('stops a picker in the middle of drawing', async () => {
    await expect(start('while true; do printf xxxx; done', { limitMs: 800 })).rejects.toThrow(
      'still busy'
    )
  })
})

describe('inspectFixture', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const fixture = (pkg: object, ...files: string[]) => {
    dir = mkdtempSync(join(tmpdir(), 'inup-bench-fixture-'))
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
    for (const file of files) writeFileSync(join(dir, file), '')
    return inspectFixture(dir)
  }

  it('reads the package manager and version from packageManager', () => {
    expect(fixture({ packageManager: 'pnpm@12.11.2+sha512.abc' }, 'pnpm-workspace.yaml')).toEqual({
      pm: 'pnpm',
      pmVersion: '12.11.2',
      workspaces: true,
    })
    expect(fixture({ packageManager: 'yarn@4.18.0', workspaces: ['packages/*'] })).toEqual({
      pm: 'yarn',
      pmVersion: '4.18.0',
      workspaces: true,
    })
  })

  it('falls back to the lockfile, then npm', () => {
    expect(fixture({ workspaces: ['packages/*'] }, 'bun.lock')).toEqual({
      pm: 'bun',
      pmVersion: null,
      workspaces: true,
    })
    expect(fixture({}, 'bun.lockb').pm).toBe('bun')
    expect(fixture({})).toEqual({ pm: 'npm', pmVersion: null, workspaces: false })
  })

  it('refuses what it cannot run', () => {
    expect(() => fixture({ packageManager: 'yarn@1.22.22' })).toThrow('Yarn 2+')
    expect(() => fixture({}, 'yarn.lock')).toThrow('Yarn 2+')
    expect(() => fixture({ packageManager: 'deno@2.0.0' })).toThrow('unsupported')
  })
})

describe('sandbox', () => {
  it('points home, the XDG folders, the temp folder and every known cache into the box', () => {
    const box = join('/bench', 'box')
    expect(sandboxEnv(box)).toEqual({
      HOME: box,
      XDG_CONFIG_HOME: join(box, '.config'),
      XDG_CACHE_HOME: join(box, '.cache'),
      XDG_DATA_HOME: join(box, '.local', 'share'),
      XDG_STATE_HOME: join(box, '.local', 'state'),
      TMPDIR: join(box, 'tmp'),
      npm_config_cache: join(box, '.npm'),
      BUN_INSTALL: join(box, '.bun'),
      BUN_INSTALL_CACHE_DIR: join(box, '.bun', 'install', 'cache'),
      YARN_GLOBAL_FOLDER: join(box, '.yarn', 'berry'),
    })
    for (const path of Object.values(sandboxEnv(box))) expect(path.startsWith(box)).toBe(true)
  })

  it('quotes for a POSIX shell', () => {
    expect(quote('/a b/cli.js')).toBe("'/a b/cli.js'")
    expect(quote("it's")).toBe("'it'\\''s'")
  })

  it('prefixes the command with the sandbox and quotes every argument', () => {
    const command = shellCommand(['node', '/a b/cli.js', '--json'], '/box')
    expect(command).toMatch(/^HOME='\/box' /)
    expect(command.endsWith(`'node' '/a b/cli.js' '--json'`)).toBe(true)
    expect(command).not.toContain('||')
  })

  it.skipIf(process.platform === 'win32')('lets exit code 1 through only when asked', () => {
    const box = mkdtempSync(join(tmpdir(), 'inup-bench-box-'))
    try {
      const status = (code: number, failsWhenOutdated: boolean) =>
        spawnSync('sh', [
          '-c',
          shellCommand(['sh', '-c', `exit ${code}`], box, { failsWhenOutdated }),
        ]).status
      expect(status(0, false)).toBe(0)
      expect(status(1, false)).toBe(1)
      expect(status(1, true)).toBe(0)
      expect(status(2, true)).not.toBe(0)
    } finally {
      rmSync(box, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('runs the command with the sandbox environment', () => {
    const box = mkdtempSync(join(tmpdir(), 'inup-bench-box-'))
    try {
      const printed = spawnSync(
        'sh',
        ['-c', shellCommand(['sh', '-c', 'printf "%s|%s" "$HOME" "$TMPDIR"'], box)],
        { encoding: 'utf8' }
      ).stdout
      expect(printed).toBe(`${box}|${join(box, 'tmp')}`)
    } finally {
      rmSync(box, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('empties the box and recreates its temp folder', () => {
    const box = mkdtempSync(join(tmpdir(), 'inup-bench-box-'))
    try {
      writeFileSync(join(box, 'cache.json'), '{}')
      expect(spawnSync('sh', ['-c', resetBoxCommand(box)]).status).toBe(0)
      expect(spawnSync('ls', ['-A', box], { encoding: 'utf8' }).stdout.trim()).toBe('tmp')
    } finally {
      rmSync(box, { recursive: true, force: true })
    }
  })
})

describe('countManifests', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const write = (path: string, pkg: object) => {
    mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, path, 'package.json'), JSON.stringify(pkg))
  }

  it('counts package.json files and the registry dependencies they name', () => {
    dir = mkdtempSync(join(tmpdir(), 'inup-bench-manifests-'))
    write('.', { devDependencies: { typescript: '^5.0.0', vitest: '^4.0.0' } })
    write('packages/a', {
      dependencies: { react: '^19.0.0', b: 'workspace:*' },
      peerDependencies: { react: '>=18' },
    })
    write('packages/b', {
      dependencies: { local: 'file:../local', linked: 'link:../x', yaml: 'catalog:' },
    })
    write('node_modules/react', { dependencies: { 'loose-envify': '^1.0.0' } })
    write('.cache/thing', { dependencies: { hidden: '^1.0.0' } })
    expect(countManifests(dir)).toEqual({ manifests: 3, dependencies: 4 })
  })
})

describe('parseAgainst', () => {
  it('reads the releases to time the build against', () => {
    expect(parseAgainst(undefined)).toEqual([])
    expect(parseAgainst('')).toEqual([])
    expect(parseAgainst('1.9.1,1.9.2')).toEqual(['1.9.1', '1.9.2'])
    expect(parseAgainst('1.10.0-rc.1')).toEqual(['1.10.0-rc.1'])
  })

  it('refuses anything but versions, which become package specs', () => {
    for (const bad of ['latest', '^1.9.0', '1.9', '1.9.1 ', 'file:../x', '1.9.1,,1.9.2']) {
      expect(() => parseAgainst(bad)).toThrow('--against')
    }
    expect(() => parseAgainst('1.9.1,1.9.1')).toThrow('twice')
  })
})

describe('installRelease', () => {
  let workdir = ''
  afterEach(() => rmSync(workdir, { recursive: true, force: true }))

  const addon = 'the released addon'
  const pin = `sha512-${createHash('sha512').update(addon).digest('base64')}`

  /** Writes what `npm install inup@v inup-host@v` leaves, as far as it is read. */
  const fakeInstall =
    ({ pinned = pin } = {}) =>
    (prefix: string, specs: string[]) => {
      const put = (path: string, content: string) => {
        mkdirSync(join(prefix, 'node_modules', path, '..'), { recursive: true })
        writeFileSync(join(prefix, 'node_modules', path), content)
      }
      put('inup/package.json', JSON.stringify({ version: '1.9.1', bin: { inup: 'dist/cli.js' } }))
      put(
        'inup/dist/shared/registry/rust-core.js',
        "exports.detectHost = () => 'host'; exports.nativeAbi = () => 'test-abi'"
      )
      put(
        'inup/dist/shared/registry/native-download.js',
        'exports.nativePackageName = (abi) => "inup-".concat(abi)'
      )
      put(
        'inup/dist/shared/registry/native-integrity.js',
        `exports.NATIVE_INTEGRITY = { 'test-abi': '${pinned}' }`
      )
      if (specs.includes('inup-test-abi@1.9.1')) put('inup-test-abi/inup.test-abi.node', addon)
      return prefix
    }

  const install = (options: { pinned?: string; core?: string } = {}) => {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-release-'))
    return installRelease('1.9.1', workdir, {
      install: fakeInstall(options),
      core: () => options.core ?? 'native',
    })
  }

  it('installs the release with its own native core where it loads it', () => {
    const release = install()
    const root = join(workdir, 'releases', '1.9.1', 'node_modules', 'inup')
    expect(release).toEqual({
      argv: [process.execPath, join(root, 'dist', 'cli.js')],
      version: '1.9.1',
    })
    expect(readFileSync(join(root, 'native', 'out', 'inup.test-abi.node'), 'utf8')).toBe(addon)
  })

  it('refuses an addon that is not the one the release pins', () => {
    expect(() => install({ pinned: 'sha512-other' })).toThrow('not the one inup 1.9.1 pins')
  })

  it('refuses a release that does not load its native core', () => {
    expect(() => install({ core: 'js' })).toThrow('inup 1.9.1 runs on js, not its native core')
  })
})

describe('timeInTurns', () => {
  it('runs every command once a round, in an order that turns around', () => {
    const rounds: { ids: string[]; runs: number; warmup: number; mode: string }[] = []
    let clock = 0
    const measure = ({ tools, runs, warmup, mode }: any) => {
      rounds.push({ ids: tools.map((one: any) => one.id), runs, warmup, mode })
      return tools.map(() => ({ times: [++clock] }))
    }
    const tools = [{ id: 'inup' }, { id: 'inup@1.9.1' }]
    const results = timeInTurns(tools, { cwd: '/', runs: 3, mode: 'warm', out: '/x', measure })
    expect(rounds).toEqual([
      { ids: ['inup', 'inup@1.9.1'], runs: 1, warmup: 1, mode: 'warm' },
      { ids: ['inup@1.9.1', 'inup'], runs: 1, warmup: 0, mode: 'warm' },
      { ids: ['inup', 'inup@1.9.1'], runs: 1, warmup: 0, mode: 'warm' },
    ])
    expect(results.inup.times).toEqual([1, 4, 5])
    expect(results['inup@1.9.1']).toMatchObject({ times: [2, 3, 6], median: 3 })
  })
})

describe('timePickers', () => {
  let workdir = ''
  afterEach(() => rmSync(workdir, { recursive: true, force: true }))

  it('runs every picker once a round, in an order that turns around', async () => {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-rounds-'))
    const tools = ['inup', 'inup@1.9.1'].map((id) => ({ id, name: id, argv: [id] }))
    const opened: string[] = []
    const measure = async ([id]: string[]) => opened.push(id)
    const results = await timePickers(tools, { cwd: '/', runs: 3, mode: 'cold', workdir, measure })
    // The first two prove that each one opens, and are not counted.
    expect(opened.slice(2)).toEqual([
      ...['inup', 'inup@1.9.1'],
      ...['inup@1.9.1', 'inup'],
      ...['inup', 'inup@1.9.1'],
    ])
    expect(results.inup.times).toEqual([3, 6, 7])
    expect(results['inup@1.9.1'].times).toEqual([4, 5, 8])
  })
})

describe('auditFailed', () => {
  const answered = JSON.stringify({ unaudited: [] })

  it.each([
    'Warning: vulnerabilities could not be checked — the advisory request failed: timeout.',
    'Warning: vulnerabilities could not be checked — timeout. 2 package(s) not audited: a, b',
    'Warning: the installed and the newer versions could not be checked for vulnerabilities — x',
  ])('sees it in what inup warns: %s', (stderr) => {
    expect(auditFailed({ stdout: '{}', stderr })).toBe(true)
  })

  it('sees it in the report, and nothing in a run that was answered', () => {
    const unaudited = JSON.stringify({ unaudited: [{ packages: ['a'] }] })
    expect(auditFailed({ stdout: unaudited, stderr: '' })).toBe(true)
    expect(auditFailed({ stdout: answered, stderr: 'Release-age cooldown: 1d' })).toBe(false)
    // 1.9.1 has no `unaudited`.
    expect(auditFailed({ stdout: '{}', stderr: '' })).toBe(false)
  })
})

describe('runs that do not count', () => {
  let workdir = ''
  afterEach(() => rmSync(workdir, { recursive: true, force: true }))
  const tools = ['inup', 'inup@1.9.1'].map((id) => ({ id, name: id, argv: [id] }))

  it('are left out of the figures, and counted', () => {
    let clock = 0
    const measure = ({ tools }: any) => tools.map(() => ({ times: [++clock] }))
    let asked = 0
    const counts = ({ id }: { id: string }) => id === 'inup' && ++asked !== 2
    const results = timeInTurns(tools, {
      ...{ cwd: '/', runs: 3, mode: 'warm', out: '/x' },
      ...{ measure, counts },
    })
    expect(results.inup).toMatchObject({ times: [1, 5], median: 3, failed: 1 })
    expect(results['inup@1.9.1']).toEqual({ failed: 3 })
  })

  it('are left out of the picker figures too', async () => {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-rounds-'))
    let clock = 0
    const measure = async (argv: string[], { audit }: { audit?: boolean }) => {
      clock++
      return audit && argv[0] === 'inup@1.9.1' ? null : clock
    }
    const results = await timePickers(tools, {
      ...{ cwd: '/', runs: 2, mode: 'cold', workdir },
      ...{ measure, audit: true },
    })
    expect(results.inup.times).toEqual([3, 6])
    expect(results.inup).not.toHaveProperty('failed')
    expect(results['inup@1.9.1']).toEqual({ failed: 2 })
  })

  /** A picker whose status line says these, one after the other. */
  const drawing = (...texts: string[]) => {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-picker-'))
    // Each in a write of its own, as they come, so that one can be cut in two.
    const script = texts.map((text) => `printf '${text}'; sleep 0.05`)
    return timePicker(['sh', '-c', `${script.join('; ')}; sleep 30`], {
      ...{ cwd: workdir, box: workdir, idleMs: 300 },
      audit: true,
    })
  }

  // The advisory service is given longer than a picker has to go quiet.
  it.skipIf(process.platform === 'win32').each([
    ['failed', ['Audit failed']],
    ['failed for some', ['Audit 0/40', '\\033[33mAudit failed for 2 of 40\\033[0m']],
    ['did not finish', ['Audit 0/40']],
    ['did not finish for the rows that came last', ['Audit 12/12', 'Audit 12/40']],
    ['is cut in two on the way', ['Audit 4/4', '0']],
  ])('are picker runs whose audit %s', async (_, texts) => {
    expect(await drawing(...texts)).toBeNull()
  })

  it.skipIf(process.platform === 'win32').each([
    ['finished', ['Audit 0/40', 'Audit 12/40', '\\033[33mAudit 40/40\\033[0m']],
    ['finished, among what else is said of it', ['Auditing packages... (0/40 checked)']],
  ])('are not picker runs whose audit %s', async (_, texts) => {
    expect(await drawing(...texts)).toEqual(expect.any(Number))
  })
})

describe('compareReleases, with the audit on', () => {
  let workdir = ''
  afterEach(() => rmSync(workdir, { recursive: true, force: true }))
  const described = { id: 'express', repo: 'expressjs/express', pm: 'npm', workspaces: false }

  /** Runs the real rounds, with stand-ins that write what a run of inup would. */
  function compare(broken: { listing?: boolean; picker?: string } = {}) {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-audit-'))
    const listed: string[][] = []
    const opened: string[] = []
    let clock = 0
    const measure = ({ tools, out }: any) => {
      const audited = basename(out).startsWith('hyperfine-express-audit-')
      if (audited && broken.listing) throw new Error('Command failed: hyperfine')
      listed.push(tools.map((tool: any) => tool.command))
      return tools.map((tool: any) => {
        const failed = audited && tool.id === 'inup@1.9.1'
        writeFileSync(join(tool.box, 'stdout'), '{}')
        writeFileSync(
          join(tool.box, 'stderr'),
          failed ? 'Warning: vulnerabilities could not be checked — x' : ''
        )
        return { times: [++clock] }
      })
    }
    const result = compareReleases(
      ['1.9.1'],
      {
        described,
        dir: workdir,
        bins: { inup: { argv: ['node', 'build.js'], version: 'now' } },
        runs: 2,
        workdir,
      },
      {
        install: (version: string) => ({ argv: ['node', `${version}.js`], version }),
        trial: () => 3,
        tryPicker: async () => 1,
        inTurns: (tools: any, options: any) => timeInTurns(tools, { ...options, measure }),
        pickers: (tools: any, options: any) => {
          if (`${basename(options.workdir)} ${options.mode}` === broken.picker) {
            return Promise.reject(new Error('x was still busy after 180 s'))
          }
          return timePickers(tools, {
            ...options,
            measure: async (argv: string[]) => {
              opened.push(argv.join(' '))
              return 1
            },
          })
        },
      }
    )
    return { result, listed, opened }
  }

  it('times inup as it runs by default too, the builds taking turns', async () => {
    const { result, listed, opened } = compare()
    const { audit, results, picker } = await result
    const commands = listed.map((round) =>
      round.map((command) => [command.includes('--no-audit'), /(\w[\w.]*)\.js/.exec(command)?.[1]])
    )
    // First run and repeat run, two rounds each: without the audit, then with it.
    expect(commands).toEqual([
      ...Array(2)
        .fill([
          [
            [true, 'build'],
            [true, '1.9.1'],
          ],
          [
            [true, '1.9.1'],
            [true, 'build'],
          ],
        ])
        .flat(),
      ...Array(2)
        .fill([
          [
            [false, 'build'],
            [false, '1.9.1'],
          ],
          [
            [false, '1.9.1'],
            [false, 'build'],
          ],
        ])
        .flat(),
    ])
    expect(opened.slice(opened.length / 2)).toContain('node build.js')
    expect(opened.slice(opened.length / 2).join()).not.toContain('--no-audit')
    expect(opened.slice(0, opened.length / 2).every((one) => one.endsWith('--no-audit'))).toBe(true)
    for (const timings of [audit.results.cold, audit.results.warm]) {
      expect(timings.inup.times).toHaveLength(2)
      expect(timings['inup@1.9.1']).toEqual({ failed: 2 })
    }
    expect(Object.keys(audit.picker.warm)).toEqual(['inup', 'inup@1.9.1'])
    // Without the audit, what a run warns about does not matter.
    expect(results.cold['inup@1.9.1'].times).toHaveLength(2)
    expect(picker.cold['inup@1.9.1'].times).toHaveLength(2)
  })

  it('keeps the rows without the audit when those with it fail, and says why', async () => {
    const { audit, results } = await compare({ listing: true }).result
    expect(audit).toEqual({ reason: 'Command failed: hyperfine', results: {}, picker: {} })
    expect(Object.keys(results.cold)).toEqual(['inup', 'inup@1.9.1'])
  })

  it('keeps what was measured with the audit on when a picker then fails', async () => {
    const { audit } = await compare({ picker: 'audit warm' }).result
    expect(Object.keys(audit.results)).toEqual(['cold', 'warm'])
    expect(Object.keys(audit.picker)).toEqual(['cold'])
    expect(audit.reason).toBe('x was still busy after 180 s')
  })

  it('keeps what was measured without it too, and goes on to the audit', async () => {
    const { results, picker, reason, audit } = await compare({ picker: 'against cold' }).result
    expect(Object.keys(results)).toEqual(['cold', 'warm'])
    expect(picker).toEqual({})
    expect(reason).toBe('x was still busy after 180 s')
    expect(Object.keys(audit.picker)).toEqual(['cold', 'warm'])
  })
})

describe('compareReleases', () => {
  let workdir = ''
  afterEach(() => rmSync(workdir, { recursive: true, force: true }))

  const described = { id: 'express', repo: 'expressjs/express', pm: 'npm', workspaces: false }
  const timed = async (tools: { id: string }[]) =>
    Object.fromEntries(tools.map(({ id }) => [id, summarize([1])]))

  /** Stand-ins for what needs npm, hyperfine and a terminal; `fail` breaks one release. */
  function compare(
    fail: { install?: string; listing?: string; picker?: string } = {},
    said = "node x.js --json exited with 1\n\u001b[31merror: unknown option '--json'\u001b[0m\n"
  ) {
    workdir = mkdtempSync(join(tmpdir(), 'inup-bench-compare-'))
    const tried: string[] = []
    const breaks = (argv: string[], version?: string) => argv.includes(`${version}.js`)
    const result = compareReleases(
      ['1.9.1', '1.9.2'],
      {
        described,
        dir: workdir,
        bins: { inup: { argv: ['node', 'build.js'], version: 'now' } },
        runs: 2,
        workdir,
      },
      {
        install: (version: string) => {
          if (version === fail.install) throw new Error(`Command failed: npm install ${version}`)
          return { argv: ['node', `${version}.js`], version }
        },
        trial: (_: unknown, __: unknown, argv: string[]) => {
          tried.push(`listing ${argv[1]}`)
          if (breaks(argv, fail.listing)) throw new Error(said)
          return 3
        },
        tryPicker: async (argv: string[]) => {
          tried.push(`picker ${argv[1]}`)
          if (breaks(argv, fail.picker)) throw new Error('x exited (1) instead of waiting')
          return 1
        },
        inTurns: (tools: { id: string }[]) =>
          Object.fromEntries(tools.map(({ id }) => [id, summarize([1])])),
        pickers: timed,
      }
    )
    return { result, tried }
  }

  it('tries each release, listing and picker, before it is timed', async () => {
    const { result, tried } = compare()
    const { tools, skipped, results, picker } = await result
    expect(tried).toEqual([
      'listing build.js',
      'listing 1.9.1.js',
      'picker 1.9.1.js',
      'listing 1.9.2.js',
      'picker 1.9.2.js',
    ])
    expect(tools.map((one: { id: string }) => one.id)).toEqual(['inup', 'inup@1.9.1', 'inup@1.9.2'])
    expect(skipped).toEqual([])
    expect(Object.keys(results.cold)).toEqual(['inup', 'inup@1.9.1', 'inup@1.9.2'])
    expect(Object.keys(picker.warm)).toEqual(['inup', 'inup@1.9.1', 'inup@1.9.2'])
  })

  it('says why a release crashed, not which Node it crashed in', async () => {
    const crash = [
      'node x.js --json exited with 1',
      'node:internal/modules/cjs/loader:1228',
      '  throw err;',
      '  ^',
      '',
      "Error: Cannot find module '/x/decode.js'",
      '    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15) {',
      "  code: 'MODULE_NOT_FOUND',",
      '  requireStack: []',
      '}',
      '',
      'Node.js v24.11.0',
      '',
    ].join('\n')
    const { skipped } = await compare({ listing: '1.9.1' }, crash).result
    expect(skipped[0].reason).toBe(
      "node x.js --json exited with 1: Error: Cannot find module '/x/decode.js'"
    )
  })

  it.each([
    ['install', 'Command failed: npm install 1.9.1'],
    ['listing', "node x.js --json exited with 1: error: unknown option '--json'"],
    ['picker', 'x exited (1) instead of waiting'],
  ])('leaves out a release whose %s fails, says why and times the rest', async (step, reason) => {
    const { result } = compare({ [step]: '1.9.1' })
    const { tools, skipped, results, picker } = await result
    expect(skipped).toEqual([{ id: 'inup@1.9.1', name: 'inup 1.9.1', reason }])
    expect(tools.map((one: { id: string }) => one.id)).toEqual(['inup', 'inup@1.9.2'])
    for (const timings of [results.cold, results.warm, picker.cold, picker.warm]) {
      expect(Object.keys(timings)).toEqual(['inup', 'inup@1.9.2'])
    }
  })
})

describe('benchmark', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const context = { described: { id: 'express' } }
  const measure = async () => ({ report: { schema: 1 }, context })
  const releases = { tools: [], skipped: [], results: {}, picker: {} }

  async function written(against: string[], compare: (...args: unknown[]) => Promise<unknown>) {
    dir = mkdtempSync(join(tmpdir(), 'inup-bench-report-'))
    const out = join(dir, 'express.json')
    await benchmark(
      { fixtureId: 'express', runs: 2, out, workdir: dir, against },
      { measure, compare }
    )
    return JSON.parse(readFileSync(out, 'utf8'))
  }

  it('times the build against the releases, and puts that in the report', async () => {
    const calls: unknown[][] = []
    const report = await written(['1.9.1'], async (...args) => {
      calls.push(args)
      return releases
    })
    expect(calls).toEqual([[['1.9.1'], context]])
    expect(report).toEqual({ schema: 1, releases })
  })

  it('compares nothing without releases', async () => {
    const report = await written([], () => Promise.reject(new Error('not asked for')))
    expect(report).toEqual({ schema: 1 })
  })

  it('keeps the other timings when the comparison fails, and says why', async () => {
    const report = await written(['1.9.1', '1.9.2'], () =>
      Promise.reject(new Error('Command failed: hyperfine'))
    )
    const reason = 'Command failed: hyperfine'
    expect(report.schema).toBe(1)
    expect(report.releases.skipped).toEqual([
      { id: 'inup@1.9.1', name: 'inup 1.9.1', reason },
      { id: 'inup@1.9.2', name: 'inup 1.9.2', reason },
    ])
    expect(report.releases.tools).toEqual([])
  })
})

describe('readArgs', () => {
  it('hands on what the command line says', () => {
    const args = ['--fixture', 'express', '--runs', '5', '--against', '1.9.1,1.9.2']
    expect(readArgs([...args, '--out', 'x.json', '--workdir', '/w'])).toEqual({
      fixtureId: 'express',
      runs: 5,
      out: resolve('x.json'),
      workdir: resolve('/w'),
      against: ['1.9.1', '1.9.2'],
    })
  })

  it('compares with nothing and runs ten times when not told', () => {
    const options = readArgs(['--fixture', 'vue-core'])
    expect(options).toMatchObject({ runs: 10, against: [] })
    expect(options.out).toBe(resolve('bench-results', 'vue-core.json'))
  })
})

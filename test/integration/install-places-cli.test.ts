import { spawn } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bundleCli } from '../../scripts/build-cli.mjs'
import { isolatedEnv } from '../helpers/isolate-npm-config'
import { startRegistry } from '../helpers/local-registry.mjs'

/**
 * Which projects the built CLI writes, and where it starts which package manager. The package
 * managers are programs that write down how they were called and leave a lockfile.
 */

const PACKAGE_MANAGERS = ['npm', 'yarn', 'pnpm', 'bun']

const PROGRAM = `
const { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } = require('node:fs')
const [name, ...args] = process.argv.slice(2)
if (args[0] === '--version') process.exit(0)
if (args[0] === 'ls') {
  console.log(JSON.stringify({ dependencies: { left: { version: '1.0.0' } } }))
  process.exit(0)
}
const call = [[name, ...args].join(' '), realpathSync.native('.')]
appendFileSync(process.env.CALLS, JSON.stringify(call) + '\\n')
if (process.env.FAILS === name) process.exit(3)
if (args.includes('-g')) process.exit(0)
const files = { npm: 'package-lock.json', yarn: 'yarn.lock', pnpm: 'pnpm-lock.yaml', bun: 'bun.lock' }
const file = existsSync('bun.lockb') ? 'bun.lockb' : files[name]
writeFileSync(file, 'written by ' + name + ' for ' + readFileSync('package.json', 'utf8'))
`

let cli = ''
let outdir = ''
let registry: Awaited<ReturnType<typeof startRegistry>>
/** Holds the repository, a sibling of it, the package managers and the home folder. */
let base = ''
let repo = ''

const manifest = (more: object = {}, version = '^1.0.0') =>
  `${JSON.stringify({ ...more, dependencies: { left: version } }, null, 2)}\n`
const members = (...globs: string[]) => manifest({ workspaces: globs })

function write(path: string, content: string | Buffer): void {
  const file = join(repo, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function writeAll(files: Record<string, string | Buffer>): void {
  for (const [path, content] of Object.entries(files)) write(path, content)
}

/** Every file below the repository with its bytes, without following links. */
function contents(folder = repo): Record<string, string> {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  return Object.fromEntries(
    files.map((file) => [slashed(relative(folder, file)), readFileSync(file, 'latin1')])
  )
}

const link = (target: string, path: string, type: 'junction' | 'file' = 'junction') => {
  mkdirSync(dirname(join(repo, path)), { recursive: true })
  symlinkSync(target, join(repo, path), type)
}
// Windows lets only administrators link files.
const canLinkFiles = process.platform !== 'win32'

const slashed = (path: string) => path.replaceAll('\\', '/')
const read = (path: string) => readFileSync(join(repo, path), 'utf8')

interface Run {
  cwd?: string
  /** The package manager whose install fails. */
  fails?: string
  /** The package managers that are not on this machine. */
  missing?: string[]
}

interface Result {
  code: number | null
  stdout: string
  stderr: string
  /** `<command> in <folder of the repository>`, in the order they ran. */
  installs: string[]
}

async function inup(args: string[], { cwd = '', fails = '', missing = [] }: Run = {}) {
  const calls = join(base, 'calls')
  writeFileSync(calls, '')
  for (const name of missing) {
    for (const file of [name, `${name}.cmd`]) rmSync(join(base, 'bin', file), { force: true })
  }
  const systemPath = process.platform === 'win32' ? String(process.env.PATH) : '/usr/bin:/bin'
  const env = {
    ...process.env,
    ...isolatedEnv(base),
    USERPROFILE: join(base, 'home'),
    XDG_CACHE_HOME: base,
    XDG_CONFIG_HOME: base,
    LOCALAPPDATA: base,
    APPDATA: base,
    NO_COLOR: '1',
    CI: '1',
    CALLS: calls,
    FAILS: fails,
    PATH: [join(base, 'bin'), systemPath].join(delimiter),
  }
  const child = spawn(process.execPath, [cli, '--no-native', ...args], {
    cwd: join(repo, cwd),
    // Without the variables that are not set: Windows knows no difference between Path and PATH.
    env: Object.fromEntries(
      Object.entries(env).filter(([name, value]) => value !== undefined && name !== 'Path')
    ),
  })
  const result: Result = { code: null, stdout: '', stderr: '', installs: [] }
  child.stdout.setEncoding('utf8').on('data', (text) => {
    result.stdout += text
  })
  child.stderr.setEncoding('utf8').on('data', (text) => {
    result.stderr += text
  })
  result.code = await new Promise((done, fail) => child.on('error', fail).on('close', done))
  result.installs = readFileSync(calls, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [command, folder] = JSON.parse(line)
      return `${command} in ${slashed(relative(repo, folder)) || '.'}`
    })
  return result
}

beforeAll(async () => {
  outdir = mkdtempSync(join(tmpdir(), 'inup-places-cli-'))
  cli = await bundleCli({ outdir })
  registry = await startRegistry({
    left: { '1.0.0': 900, '1.1.0': 800 },
    right: { '1.0.0': 900, '1.1.0': 800 },
  })
}, 60_000)

afterAll(async () => {
  await registry.close()
  rmSync(outdir, { recursive: true, force: true })
})

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-places-run-')))
  repo = join(base, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(base, 'home'))
  writeFileSync(join(base, 'home', '.npmrc'), `registry=${registry.url}\n`)
  mkdirSync(join(base, 'bin'))
  const program = join(base, 'bin', 'program.js')
  writeFileSync(program, PROGRAM)
  for (const name of PACKAGE_MANAGERS) {
    const file = join(base, 'bin', name)
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${program}" ${name} "$@"\n`)
    chmodSync(file, 0o755)
    writeFileSync(`${file}.cmd`, `@"${process.execPath}" "${program}" ${name} %*\r\n`)
  }
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

/** An npm project at the root and one of each other kind in examples/, listed by nobody. */
const EXAMPLES = {
  'package.json': manifest(),
  'package-lock.json': '{}',
  'examples/a-yarn/package.json': manifest(),
  'examples/a-yarn/yarn.lock': '# yarn lockfile v1\n',
  'examples/b-pnpm/package.json': manifest(),
  'examples/b-pnpm/pnpm-lock.yaml': "lockfileVersion: '9.0'\r\n",
  'examples/c-bun/package.json': manifest(),
  'examples/c-bun/bun.lockb': Buffer.from([0x23, 0xff, 0x00, 0xfe, 0x0a]),
  'examples/d-field/package.json': manifest({ packageManager: 'pnpm@10.0.0' }),
}

describe('inup --apply installs', { timeout: 60_000 }, () => {
  it('each project of its own with its own package manager', async () => {
    writeAll(EXAMPLES)
    const before = Object.keys(contents())
    const { code, installs } = await inup(['--apply'])

    expect(installs).toEqual([
      'npm install in .',
      'yarn install --no-immutable in examples/a-yarn',
      'pnpm install --no-frozen-lockfile in examples/b-pnpm',
      'bun install in examples/c-bun',
      'pnpm install --no-frozen-lockfile in examples/d-field',
    ])
    expect(code).toBe(0)
    // No lockfile of another package manager appears beside the ones that are there.
    expect(Object.keys(contents()).sort()).toEqual(
      [...before, 'examples/d-field/pnpm-lock.yaml'].sort()
    )
    expect(read('examples/a-yarn/yarn.lock')).toContain('^1.1.0')
  })

  it('every project with the one of --package-manager', async () => {
    writeAll(EXAMPLES)
    const { installs } = await inup(['--apply', '--package-manager', 'yarn'])
    expect(installs).toEqual(
      ['.', 'a-yarn', 'b-pnpm', 'c-bun', 'd-field'].map(
        (name) => `yarn install --no-immutable in ${name === '.' ? name : `examples/${name}`}`
      )
    )
  })

  it('members once at the root, whatever lockfile is left in them', async () => {
    writeAll({
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package.json': manifest(),
      'packages/a/yarn.lock': '# yarn lockfile v1\n',
      'packages/b/package.json': manifest(),
      'packages/b/package-lock.json': '{}',
    })
    const { code, installs } = await inup(['--apply'])
    expect(installs).toEqual(['npm install in .'])
    expect(code).toBe(0)
    expect(read('packages/a/yarn.lock')).toBe('# yarn lockfile v1\n')
    expect(read('packages/b/package-lock.json')).toBe('{}')
  })

  it('a project that the workspace around it does not list in its own folder', async () => {
    writeAll({
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package.json': manifest(),
      'tools/x/package.json': manifest(),
      'tools/x/package-lock.json': '{}',
      'tools/y/package.json': manifest(),
      'tools/y/node_modules/left/package.json': '{}',
    })
    const { installs } = await inup(['--apply'])
    expect(installs).toEqual([
      'npm install in .',
      'npm install in tools/x',
      'npm install in tools/y',
    ])
  })

  it.each([
    { version: 'Yarn 1, which has it in both lockfiles', yarn: 1, places: ['.', 'packages/x'] },
    { version: 'Yarn 4', yarn: 4, places: ['packages/x'] },
  ])('an excluded folder of its own with $version', async ({ yarn, places }) => {
    const lockfile = yarn === 1 ? '# yarn lockfile v1\n' : '__metadata:\n  version: 8\n'
    writeAll({
      'package.json': JSON.stringify({ workspaces: ['packages/*', '!packages/x'] }),
      'yarn.lock': lockfile,
      'packages/x/package.json': manifest(),
      'packages/x/yarn.lock': lockfile,
    })
    const { code, installs, stdout } = await inup(['--apply'])
    expect(installs).toEqual(places.map((place) => `yarn install --no-immutable in ${place}`))
    expect(stdout).not.toContain('Not installed')
    expect(code).toBe(0)
  })

  it('one below a pnpm workspace so that pnpm does not take the workspace for it', async () => {
    writeAll({
      'package.json': manifest(),
      'pnpm-workspace.yaml': 'packages: [packages/*]\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'packages/a/package.json': manifest(),
      'examples/x/package.json': manifest(),
      'examples/x/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    })
    const { installs } = await inup(['--apply'])
    expect(installs).toEqual([
      'pnpm install --no-frozen-lockfile in .',
      'pnpm install --no-frozen-lockfile --ignore-workspace in examples/x',
    ])
  })

  it('a pnpm workspace without a lockfile with pnpm', async () => {
    writeAll({
      'package.json': '{}',
      'pnpm-workspace.yaml': 'packages: [packages/*]\n',
      'packages/a/package.json': manifest(),
    })
    const { installs, stderr } = await inup(['--apply'])
    expect(installs).toEqual(['pnpm install --no-frozen-lockfile in .'])
    expect(stderr).not.toContain('No package manager detected')
  })

  it.each([
    { name: 'a member', dir: 'packages/a', installs: ['npm install in .'] },
    {
      name: 'a project of its own',
      dir: 'examples/x',
      installs: ['yarn install --no-immutable in examples/x'],
    },
  ])('$name that --dir names, or inup is started in', async ({ dir, installs }) => {
    writeAll({
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package.json': manifest(),
      'packages/a/yarn.lock': '# yarn lockfile v1\n',
      'examples/x/package.json': manifest(),
      'examples/x/yarn.lock': '# yarn lockfile v1\n',
    })
    const before = contents()
    const named = await inup(['--apply', '--dir', dir])
    expect(named.installs).toEqual(installs)

    writeAll(before)
    const started = await inup(['--apply'], { cwd: dir })
    expect(started.installs).toEqual(installs)
    // The other two manifests are not part of the run.
    expect(contents()).toMatchObject({ 'package.json': before['package.json'] })
  })

  it('global packages with one command, and nothing in the project', async () => {
    writeAll(EXAMPLES)
    const before = contents()
    const { code, installs } = await inup(['-g', '--apply', '--package-manager', 'npm'])
    expect(installs).toHaveLength(1)
    expect(installs[0]).toMatch(/^npm install -g left@1\.1\.0 in \.\./)
    expect(code).toBe(0)
    expect(contents()).toEqual(before)
  })

  it('nothing where Yarn would refuse to, and says so', async () => {
    writeAll({
      'package.json': members('packages/*'),
      'yarn.lock': '__metadata:\n  version: 8\n',
      'packages/a/package.json': manifest(),
      'tools/x/package.json': manifest(),
      'tools/x/node_modules/left/package.json': '{}',
    })
    const { code, installs, stdout } = await inup(['--apply'])
    expect(installs).toEqual(['yarn install --no-immutable in .'])
    expect(stdout).toContain(`No install in ${join(repo, 'tools', 'x')}: no workspace lists it`)
    expect(read('tools/x/package.json')).toContain('^1.1.0')
    expect(code).toBe(0)
  })
})

describe('a project that only the lockfile of the workspace knows', { timeout: 60_000 }, () => {
  const bunLock = `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "root",
    },
    "packages/a/test/fix": {
      "name": "fix",
      "dependencies": {
        "left": "^1.0.0",
      },
    },
  },
}
`
  const npmLock = JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'local/l': {} } })

  it.each([
    {
      name: 'a folder that Bun 1.3 keeps as a member although a ! pattern excludes it',
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/**', '!**/test/**'] }),
        'bun.lock': bunLock,
      },
      project: 'packages/a/test/fix',
      install: 'bun install in .',
    },
    {
      name: 'a folder that is a dependency of the workspace',
      files: {
        'package.json': JSON.stringify({
          workspaces: ['packages/*'],
          dependencies: { l: 'file:./local/l' },
        }),
        'package-lock.json': npmLock,
      },
      project: 'local/l',
      install: 'npm install in .',
    },
  ])('is installed at the root: $name', async ({ files, project, install }) => {
    writeAll({ ...files, [`${project}/package.json`]: manifest() })
    const before = Object.keys(contents()).sort()
    const { code, installs, stdout } = await inup(['--apply'])
    expect(installs).toEqual([install])
    expect(stdout).not.toContain('Not installed')
    expect(Object.keys(contents()).sort()).toEqual(before)
    expect(read(`${project}/package.json`)).toBe(manifest({}, '^1.1.0'))
    expect(code).toBe(0)
  })
})

describe('projects in a workspace that were never installed', { timeout: 60_000 }, () => {
  const YAML = { 'pnpm-workspace.yaml': 'packages: [packages/*]\n' }
  const KINDS = [
    { name: 'npm', lockfile: 'package-lock.json', content: '{}', install: 'npm install' },
    {
      name: 'pnpm',
      lockfile: 'pnpm-lock.yaml',
      content: "lockfileVersion: '9.0'\n",
      install: 'pnpm install --no-frozen-lockfile',
      inside: ' --ignore-workspace',
      files: YAML,
    },
    {
      name: 'Yarn 1',
      lockfile: 'yarn.lock',
      content: '# yarn lockfile v1\n',
      install: 'yarn install --no-immutable',
      // Its lockfile doesn't say which projects the workspace has.
      reason: 'membershipUnknown',
    },
    {
      name: 'Yarn 4',
      lockfile: 'yarn.lock',
      content: '__metadata:\n  version: 8\n',
      install: 'yarn install --no-immutable',
    },
    { name: 'Bun', lockfile: 'bun.lock', content: '{}', install: 'bun install' },
  ]
  const names = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `packages/create-app/template-${name}`)
  const templates = Object.fromEntries(names.map((dir) => [`${dir}/package.json`, manifest()]))
  const listed = `(${names.slice(0, 5).join(', ')} and 1 more)`
  const LINES = {
    neverInstalled: `Not installed: 6 projects that were never installed before ${listed}`,
    membershipUnknown: `Not installed: 6 projects that the workspace doesn't seem to list ${listed}. Its lockfile doesn't name its projects: if one of these is part of it, run the install at the workspace's root.`,
  }
  const LINE = LINES.neverInstalled

  it.each(KINDS)('get their versions but no files, with $name', async (kind) => {
    const { lockfile, content, install, inside = '', files = {}, reason = 'neverInstalled' } = kind
    writeAll({
      ...files,
      ...templates,
      'package.json': members('packages/*'),
      [lockfile]: content,
      'packages/create-app/package.json': manifest(),
      'packages/create-app/template-locked/package.json': manifest(),
      [`packages/create-app/template-locked/${lockfile}`]: content,
    })
    const before = Object.keys(contents()).sort()
    const { code, installs, stdout, stderr } = await inup(['--apply', '--json'])

    expect(installs).toEqual([
      `${install} in .`,
      `${install}${inside} in packages/create-app/template-locked`,
    ])
    expect(Object.keys(contents()).sort()).toEqual(before)
    for (const dir of names) expect(read(`${dir}/package.json`)).toBe(manifest({}, '^1.1.0'))
    expect(code).toBe(0)
    // On stderr once.
    expect(stderr.split('\n').filter((line) => /install(ed)?:|No install/i.test(line))).toEqual([
      expect.stringContaining(LINES[reason as keyof typeof LINES]),
    ])
    expect(stderr).not.toMatch(/fail/i)
    const { outdated, notInstalled } = JSON.parse(stdout)
    expect(outdated).toHaveLength(9)
    const reported = names.map((dir) => {
      return { packageJsonPath: join(repo, dir, 'package.json'), reason }
    })
    expect(notInstalled).toEqual(reported)
  })

  it('get no files as members of a member, whose own dependencies are installed', async () => {
    writeAll({
      'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
      'package-lock.json': '{}',
      'packages/in/package.json': members('sub/*'),
      'packages/in/sub/s/package.json': manifest(),
    })
    const before = Object.keys(contents()).sort()
    const { code, installs, stdout } = await inup(['--apply'])
    expect(installs).toEqual(['npm install in .'])
    expect(Object.keys(contents()).sort()).toEqual(before)
    expect(read('packages/in/sub/s/package.json')).toBe(manifest({}, '^1.1.0'))
    expect(stdout).toContain(
      'Not installed: 1 project that was never installed before (packages/in/sub/s)'
    )
    expect(code).toBe(0)

    // In the member itself npm would install the workspace above it.
    write('packages/in/package-lock.json', '{}')
    write('packages/in/sub/s/package.json', manifest())
    const again = await inup(['--apply'])
    expect(again.installs).toEqual(['npm install in packages/in/sub/s'])
    expect(again.stdout).not.toContain('Not installed')
  })

  it('stay as they are when --verify fails, whatever the command leaves in them', async () => {
    writeAll({
      ...templates,
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'check.js': `const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
        const dirs = ${JSON.stringify(names)}
        for (const dir of dirs) {
          mkdirSync(dir + '/node_modules', { recursive: true })
          writeFileSync(dir + '/package-lock.json', 'by the check')
        }
        if (readFileSync('package.json', 'utf8').includes('1.1.0')) process.exit(1)`,
    })
    const { code, installs, stdout } = await inup([
      '--apply',
      '--verify',
      `"${process.execPath}" check.js`,
    ])
    expect(code).toBe(0)
    // The upgrade, and once more after the files were put back.
    expect(installs).toEqual(['npm install in .', 'npm install in .'])
    expect(stdout.split(LINE)).toHaveLength(2)
    expect(read('package-lock.json')).toBe('{}')
    for (const dir of names) {
      expect(read(`${dir}/package.json`)).toBe(manifest())
      // inup didn't write this one, so it doesn't take it away.
      expect(read(`${dir}/package-lock.json`)).toBe('by the check')
    }
  })

  it('are installed when inup is started there', async () => {
    writeAll({ ...templates, 'package.json': members('packages/*'), 'package-lock.json': '{}' })
    const named = await inup(['--apply', '--dir', names[0]])
    expect(named.installs).toEqual([`npm install in ${names[0]}`])
    const started = await inup(['--apply'], { cwd: names[1] })
    expect(started.installs).toEqual([`npm install in ${names[1]}`])
    expect(named.stdout + started.stdout).not.toContain('Not installed')
  })
})

describe('--agent', { timeout: 60_000 }, () => {
  const NO_INSTALL = 'Versions only, no install'
  /** The first of the next steps, what is said of `left`, and the section on what isn't installed. */
  const parts = (report: string) => {
    const [headline, ...sections] = report.split(/^## /m)
    const steps = sections.find((part) => part.startsWith('Next steps')) ?? ''
    return {
      upgraded: headline.split('\n').find((line) => line.startsWith('Upgraded')),
      step: steps.split('\n').find((line) => line.startsWith('- ')),
      installed: /installed ([\d.]+)/.exec(report)?.[1],
      noInstall: sections
        .find((part) => part.startsWith(NO_INSTALL))
        ?.split('\n')
        .filter((line) => line.startsWith('- ')),
    }
  }
  const TESTS =
    'Add `--verify "npm test"`, or whatever runs the tests here, to put back the ones they fail with.'
  const NEVER = (...files: string[]) =>
    `- Never installed before, as is usual for templates and fixtures: ${files.join(', ')}. To have one installed, start inup in its folder. Yarn 2 and newer need an empty yarn.lock there first.`
  const UNNAMED =
    "- The workspace doesn't seem to list these, and its lockfile doesn't name its projects, as with Yarn 1 or Bun's bun.lockb: templates/a/package.json. Nothing was installed for them. If one is part of the workspace, run the install at the workspace's root."
  const REFUSED =
    '- Yarn refuses to install these, because no workspace lists them and they have no yarn.lock: tools/x/package.json. An empty yarn.lock next to it makes one a project of its own. Whether it should be one is for the user to decide.'
  const left = (version: string) => JSON.stringify({ name: 'left', version })

  it.each([
    {
      name: 'a project with another package manager than the one above it',
      files: {
        'package.json': manifest(),
        'package-lock.json': '{}',
        'node_modules/left/package.json': left('1.0.5'),
        'examples/a/package.json': manifest({}, '~1.0.0'),
        'examples/a/yarn.lock': '# yarn lockfile v1\n',
      },
      args: ['--target', 'latest'],
      look: {
        step: `- \`inup --apply --agent\` writes the compatible updates and installs. ${TESTS}`,
        installed: '1.0.5',
      },
      apply: {
        upgraded: 'Upgraded 1 package in 2 files and installed.',
        step: '- Run the build and the tests, then commit the changed manifests and lockfiles.',
      },
      installs: ['npm install in .', 'yarn install --no-immutable in examples/a'],
    },
    {
      name: 'one that was never installed, beside a member',
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'package-lock.json': '{}',
        'packages/a/package.json': manifest(),
        'templates/a/package.json': manifest(),
      },
      look: {
        step: `- \`inup --apply --agent\` writes the compatible updates and installs, except where "${NO_INSTALL}" says so. ${TESTS}`,
        noInstall: [NEVER('templates/a/package.json')],
      },
      apply: {
        upgraded: `Upgraded 1 package in 2 files and installed, except where "${NO_INSTALL}" says so.`,
        step: '- Run the build and the tests, then commit the changed manifests and lockfiles.',
        noInstall: [NEVER('templates/a/package.json')],
      },
      installs: ['npm install in .'],
    },
    {
      name: 'only one that was never installed, without the version that the workspace has',
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'package-lock.json': '{}',
        'node_modules/left/package.json': left('1.0.5'),
        'templates/a/package.json': manifest(),
      },
      look: {
        step: `- \`inup --apply --agent\` writes the compatible updates. It installs nothing: see "${NO_INSTALL}".`,
        noInstall: [NEVER('templates/a/package.json')],
      },
      apply: {
        upgraded: `Upgraded 1 package in 1 file. Nothing was installed: see "${NO_INSTALL}".`,
        step: '- Commit the changed manifests. No lockfile changed, because nothing was installed.',
        noInstall: [NEVER('templates/a/package.json')],
      },
      installs: [],
    },
    {
      name: 'one that the lockfile cannot tell of',
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'yarn.lock': '# yarn lockfile v1\n',
        'templates/a/package.json': manifest(),
      },
      look: {
        step: `- \`inup --apply --agent\` writes the compatible updates. It installs nothing: see "${NO_INSTALL}".`,
        noInstall: [UNNAMED],
      },
      apply: {
        upgraded: `Upgraded 1 package in 1 file. Nothing was installed: see "${NO_INSTALL}".`,
        step: '- Commit the changed manifests. No lockfile changed, because nothing was installed.',
        noInstall: [UNNAMED],
      },
      installs: [],
    },
    {
      name: 'one that Yarn refuses to install',
      files: {
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'yarn.lock': '__metadata:\n  version: 8\n',
        'tools/x/package.json': manifest(),
        'tools/x/node_modules/left/package.json': left('1.0.5'),
      },
      look: {
        step: `- \`inup --apply --agent\` writes the compatible updates. It installs nothing: see "${NO_INSTALL}".`,
        installed: '1.0.5',
        noInstall: [REFUSED],
      },
      apply: {
        upgraded: `Upgraded 1 package in 1 file. Nothing was installed: see "${NO_INSTALL}".`,
        step: '- Commit the changed manifests. No lockfile changed, because nothing was installed.',
        noInstall: [REFUSED],
      },
      installs: [],
    },
  ])('is right about $name', async ({ files, args = [], look, apply, installs }) => {
    writeAll(files)
    const before = contents()
    expect(parts((await inup(['--agent'])).stdout)).toEqual(look)
    expect(contents()).toEqual(before)

    const applied = await inup(['--apply', ...args, '--agent'])
    expect(parts(applied.stdout)).toEqual(apply)
    expect(applied.installs).toEqual(installs)
    expect(applied.code).toBe(0)
  })
})

describe('an install that fails', { timeout: 60_000 }, () => {
  it('is named with the command and the folder to run it in, and the others still run', async () => {
    writeAll(EXAMPLES)
    const { code, installs, stderr } = await inup(['--apply'], { fails: 'yarn', missing: ['bun'] })
    expect(installs).toHaveLength(4)
    expect(code).toBe(2)
    const folder = (name: string) => join(repo, 'examples', name)
    // On Windows the command goes through cmd, which says itself that there is no bun, and ends with 1.
    const noBun =
      process.platform === 'win32' ? 'bun install exited with code 1' : 'bun is not installed'
    expect(stderr).toContain(
      [
        'Run `yarn install --no-immutable` in:',
        `  ${folder('a-yarn')} (yarn install --no-immutable exited with code 3)`,
        'Run `bun install` in:',
        `  ${folder('c-bun')} (${noBun})`,
      ].join('\n')
    )
  })
})

describe('--verify that fails', { timeout: 60_000 }, () => {
  it('puts back each lockfile as it was, and takes away the ones it added', async () => {
    writeAll(EXAMPLES)
    write(
      'check.js',
      `const { readFileSync } = require('node:fs')
      const names = ['.', 'examples/a-yarn', 'examples/b-pnpm', 'examples/c-bun', 'examples/d-field']
      const isNew = (name) => readFileSync(name + '/package.json', 'utf8').includes('1.1.0')
      if (names.some(isNew)) process.exit(1)`
    )
    const before = contents()
    const { code, stderr, installs } = await inup([
      '--apply',
      '--verify',
      `"${process.execPath}" check.js`,
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: expect.any(String) })
    expect(installs).toHaveLength(10)
    expect(contents()).toEqual(before)
  })
})

describe('a version that pnpm holds with a patch', { timeout: 60_000 }, () => {
  it('is held in the workspace that has the patch, not in a project that only lies in it', async () => {
    writeAll({
      'package.json': '{}',
      'pnpm-workspace.yaml':
        'packages: [packages/*]\npatchedDependencies:\n  left@1.0.0: patches/left.patch\n',
      'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
      'packages/a/package.json': manifest(),
      'examples/x/package.json': manifest(),
      'examples/x/pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    })
    const { installs } = await inup(['--apply'])
    expect(installs).toEqual(['pnpm install --no-frozen-lockfile --ignore-workspace in examples/x'])
    expect(read('packages/a/package.json')).toBe(manifest())
    expect(read('examples/x/package.json')).toBe(manifest({}, '^1.1.0'))
  })
})

describe('links', { timeout: 60_000 }, () => {
  it('that lead out of the repository are neither followed nor written, and are named', async () => {
    const sibling = join(base, 'sibling')
    cpSync(repo, sibling, { recursive: true })
    writeFileSync(join(sibling, 'package.json'), manifest())
    writeFileSync(join(sibling, 'package-lock.json'), '{}')
    mkdirSync(join(base, 'photos'))
    writeAll({ 'package.json': manifest(), 'package-lock.json': '{}', 'app/readme.md': '' })
    link(sibling, 'linked')
    link(join(base, 'photos'), 'photos')
    if (canLinkFiles) link(join(sibling, 'package.json'), 'app/package.json', 'file')

    const before = contents(sibling)
    const { code, installs, stdout, stderr } = await inup(['--apply', '--json'])
    expect(contents(sibling)).toEqual(before)
    expect(installs).toEqual(['npm install in .'])
    expect(code).toBe(0)
    const named = canLinkFiles ? 'app/package.json, linked' : 'linked'
    expect(stderr.split('\n').filter((line) => line.includes('link'))).toEqual([
      `⚠️  Not checked, because the link leads out of ${repo}: ${named}`,
    ])
    expect(JSON.parse(stdout).outdated).toHaveLength(1)
  })

  it('that stay inside work, and a package counts once', async () => {
    writeAll({
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package.json': manifest(),
      'sources/b/package.json': manifest(),
    })
    link(join(repo, 'packages', 'a'), 'apps/web/shared')
    link(join(repo, 'sources'), 'all')
    link(repo, 'packages/a/parent')
    if (canLinkFiles) link(join(repo, 'sources', 'b', 'package.json'), 'other/package.json', 'file')

    const { stdout, stderr } = await inup(['--json'])
    const found = JSON.parse(stdout).outdated.map((entry: { packageJsonPath: string }) =>
      slashed(relative(repo, entry.packageJsonPath))
    )
    expect(found.sort()).toEqual([
      'package.json',
      'packages/a/package.json',
      'sources/b/package.json',
    ])
    expect(stderr).not.toContain('Not checked')
  })

  describe('to a project that a workspace lists by the link', () => {
    const LOCKFILES = {
      npm: { 'package-lock.json': '{}' },
      yarn: { 'yarn.lock': '# yarn lockfile v1\n' },
      pnpm: { 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': 'packages: [packages/*]\n' },
      bun: { 'bun.lock': '{}' },
    }
    const INSTALLS = {
      npm: 'npm install',
      yarn: 'yarn install --no-immutable',
      pnpm: 'pnpm install --no-frozen-lockfile',
      bun: 'bun install',
    }

    it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)('have %s run at the root', async (name) => {
      writeAll({
        ...LOCKFILES[name],
        'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'src/package.json': '{}',
        'src/a/package.json': manifest(),
      })
      link(join(repo, 'src', 'a'), 'packages/a')
      const before = Object.keys(contents()).sort()
      // Named by the folder, by the link, and as a part of the repository.
      for (const args of [[], ['--dir', 'src/a'], ['--dir', 'packages/a'], ['--dir', 'src']]) {
        write('src/a/package.json', manifest())
        const { code, installs, stdout } = await inup(['--apply', ...args])
        expect({ args, installs }).toEqual({ args, installs: [`${INSTALLS[name]} in .`] })
        expect(read('src/a/package.json')).toBe(manifest({}, '^1.1.0'))
        expect(Object.keys(contents()).sort()).toEqual(before)
        expect(stdout).toContain('Successfully upgraded')
        expect(stdout).not.toContain('Not installed')
        expect(code).toBe(0)
      }
    })

    it('have every workspace installed that has one, and put back by --verify', async () => {
      writeAll({
        'package.json': '{}',
        'one/package.json': members('packages/*'),
        'one/package-lock.json': '{}',
        'two/package.json': JSON.stringify({ workspaces: ['packages/*'] }),
        'two/yarn.lock': '# yarn lockfile v1\n',
        'shared/a/package.json': manifest(),
      })
      link(join(repo, 'shared', 'a'), 'one/packages/a')
      link(join(repo, 'shared', 'a'), 'two/packages/a')
      const before = contents()
      const check = `"${process.execPath}" -e "process.exit(require('./shared/a/package.json').dependencies.left === '^1.0.0' ? 0 : 1)"`
      const { code, installs } = await inup(['--apply', '--verify', check])
      const both = ['npm install in one', 'yarn install --no-immutable in two']
      expect(installs.slice(0, 2)).toEqual(both)
      expect(installs.slice(-2)).toEqual(both)
      expect(read('two/yarn.lock')).toBe(before['two/yarn.lock'])
      expect(read('shared/a/package.json')).toBe(manifest())
      expect(code).toBe(0)
    })
  })

  it.skipIf(!canLinkFiles)('to a package.json install where the link is', async () => {
    writeAll({
      'conf/root.json': members('packages/*'),
      'conf/package.json': manifest(),
      'package-lock.json': '{}',
    })
    link('conf/root.json', 'package.json', 'file')
    link('../../conf/package.json', 'packages/m/package.json', 'file')
    const before = Object.keys(contents()).sort()
    const { code, installs, stdout } = await inup(['--apply'])
    expect(installs).toEqual(['npm install in .'])
    expect(read('conf/package.json')).toBe(manifest({}, '^1.1.0'))
    expect(read('conf/root.json')).toContain('^1.1.0')
    expect(lstatSync(join(repo, 'package.json')).isSymbolicLink()).toBe(true)
    expect(Object.keys(contents()).sort()).toEqual(before)
    expect(stdout).not.toContain('Not installed')
    expect(code).toBe(0)
  })

  it('to the repository itself are a way in', async () => {
    writeAll({
      'package.json': members('packages/*'),
      'package-lock.json': '{}',
      'packages/a/package.json': manifest(),
    })
    symlinkSync(repo, join(base, 'shortcut'), 'junction')
    const { code, installs, stderr } = await inup(['--apply', '--dir', join(base, 'shortcut')])
    expect(installs).toEqual(['npm install in .'])
    expect(read('packages/a/package.json')).toBe(manifest({}, '^1.1.0'))
    expect(stderr).not.toContain('Not checked')
    expect(code).toBe(0)
    expect(existsSync(join(repo, 'packages', 'a', 'package-lock.json'))).toBe(false)
  })
})

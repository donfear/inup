// inup and the real npm, pnpm, Yarn and Bun have to agree about a release-age cooldown: what inup
// writes, the install must accept.
//
//   pnpm build && node test/e2e/release-age.mjs [npm|pnpm|yarn|bun ...]
//
// The packages come from a registry on this machine, the package managers from npm, in the versions
// below and with a home directory of their own. TOOLS=<folder> takes them from there instead.
import { execFile } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  age,
  CONFIGS,
  ENV,
  FILES,
  list,
  MEMBER_CONFIGS,
  PACKAGES,
} from '../fixtures/release-age-configs.mjs'
import { startRegistry } from '../helpers/local-registry.mjs'

const VERSIONS = {
  npm: 'npm@12.2.3',
  pnpm: 'pnpm@12.31.0',
  yarn: '@yarnpkg/cli-dist@4.19.0',
  bun: 'bun@1.5.0',
}
const CLI = process.env.INUP_CLI ?? resolve(fileURLToPath(import.meta.url), '../../../dist/cli.js')

const HOUR = 1
const OLD = 24 * 60
const registry = await startRegistry(
  { ...PACKAGES, vuln: { '1.0.1': HOUR, '1.0.0': OLD } },
  { vuln: { severity: 'critical', vulnerable_versions: '<1.0.1' } }
)
const root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-e2e-age-')))
const tools = process.env.TOOLS ?? join(root, 'tools')

/** Runs a command, and has its exit code and output instead of an error. */
const run = (command, args, cwd, env) =>
  new Promise((done) => {
    const shell = process.platform === 'win32' && command !== process.execPath
    execFile(command, args, { cwd, env, shell, timeout: 180_000 }, (error, stdout, stderr) =>
      done({ code: error ? (error.code ?? error.signal) : 0, stdout, stderr })
    )
  })

/** Nothing of the machine but its PATH: its config and its stores stay out of it. */
const isolated = (home) => ({
  PATH: [join(tools, 'node_modules/.bin'), process.env.PATH].join(delimiter),
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_CACHE_HOME: join(home, 'cache'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_STATE_HOME: join(home, 'state'),
  PNPM_HOME: join(home, 'pnpm'),
  NO_COLOR: '1',
  npm_config_ignore_scripts: 'true',
  npm_config_audit: 'false',
  YARN_NPM_REGISTRY_SERVER: registry.url,
  YARN_UNSAFE_HTTP_WHITELIST: '127.0.0.1',
  YARN_NODE_LINKER: 'node-modules',
  YARN_ENABLE_GLOBAL_CACHE: 'false',
  YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
  YARN_ENABLE_SCRIPTS: 'false',
  YARN_ENABLE_TELEMETRY: 'false',
  ...ENV,
})

async function testManager(pm) {
  const log = []
  let failed = false
  const same = (label, found, expected) => {
    const ok = JSON.stringify(found) === JSON.stringify(expected)
    failed ||= !ok
    const wrong = `: expected ${JSON.stringify(expected)}, found ${JSON.stringify(found)}`
    log.push(`${ok ? 'ok' : 'WRONG'}: ${label}${ok ? '' : wrong}`)
  }

  let count = 0
  /** A project of `pm`, below a home directory of its own. */
  const project = (files, homeFiles = {}) => {
    const base = join(root, `${pm}-${count++}`)
    const dir = join(base, 'project')
    const home = join(base, 'home')
    const write = (folder, contents) => {
      for (const [name, content] of Object.entries(contents)) {
        const file = join(folder, name)
        mkdirSync(dirname(file), { recursive: true })
        // The registry of inup, and of all package managers but Yarn.
        const isNpmrc = name.endsWith('.npmrc')
        writeFileSync(file, isNpmrc ? `registry=${registry.url}\n${content}` : content)
      }
    }
    mkdirSync(home, { recursive: true })
    write(home, homeFiles)
    write(dir, { '.npmrc': '', ...(pm === 'yarn' && { 'yarn.lock': '' }), ...files })
    const env = isolated(home)
    return {
      dir,
      install: () => run(pm, ['install'], dir, env),
      inup: (args, cwd = dir) =>
        run(process.execPath, [CLI, '--package-manager', pm, ...args], cwd, env),
      range: (name, file = 'package.json') =>
        JSON.parse(readFileSync(join(dir, file), 'utf8')).dependencies[name],
      installed: (name) => {
        const file = join(dir, 'node_modules', name, 'package.json')
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).version : 'nothing'
      },
    }
  }
  const manifest = (fields) => JSON.stringify({ name: 'fixture', version: '1.0.0', ...fields })
  const { project: file, home: homeFile } = FILES[pm]

  // Each way to write a cooldown: inup offers no version that the package manager wouldn't install.
  const names = Object.keys(PACKAGES)
  const dependencies = Object.fromEntries(names.map((name) => [name, '^1.0.0']))
  for (const config of CONFIGS.filter((config) => config.pm === pm)) {
    const { dir: _, ...made } = project(
      { 'package.json': manifest({ dependencies }), [file]: config.project },
      config.home && { [homeFile]: config.home }
    )
    const { stdout } = await made.inup(['--json', '--no-audit'])
    const offered = JSON.parse(stdout).outdated.map((entry) => entry.name)
    same(`${config.name}: inup offers`, offered.sort(), [...config.offers].sort())
    const { code } = await made.install()
    const { installs = config.offers } = config
    const fresh = names.filter((name) => made.installed(name) === '1.1.0')
    const found = code === 0 ? fresh.sort() : null
    same(`${config.name}: ${pm} installs`, found, installs && [...installs].sort())
  }

  /**
   * A security fix that two cooldowns hold back: the hint has to be enough. Followed only for inup's
   * list, the package manager refuses the install, or there would be nothing to test.
   */
  const followHint = async (label, files, flags, inupConfig) => {
    const start = {
      'package.json': manifest({ ...files.manifest, dependencies: { vuln: '^1.0.0' } }),
      ...files.config,
      'inup.config.json': JSON.stringify(inupConfig),
    }
    for (const lists of [1, 2]) {
      const made = project(start)
      const { code, stdout } = await made.inup(['--check', ...flags])
      const hint = /To take it now, add (.*)\.$/m.exec(stdout)?.[1] ?? stdout
      const steps = [...hint.matchAll(/"([^"]+)" to (\S+) in (.+?)(?= and "|$)/g)]
      const places = steps.map(([, , , place]) => place)
      same(
        `${label}: --check names both lists`,
        [code, places],
        [1, ['the inup config file', file]]
      )
      for (const [, entry, key, place] of steps.slice(0, lists)) {
        const own = place === 'the inup config file'
        const text = own ? JSON.stringify({ ...inupConfig, [key]: [entry] }) : list[pm](entry)
        if (own) writeFileSync(join(made.dir, 'inup.config.json'), text)
        else if (!text.startsWith(key)) same(`${label}: the key`, key, text)
        else appendFileSync(join(made.dir, place), text)
      }
      const applied = await made.inup(['--apply', ...flags])
      const result = [applied.code, made.range('vuln'), made.installed('vuln')]
      if (lists === 1) same(`${label}: with one list, ${pm} refuses it`, result.slice(0, 1), [2])
      else same(`${label}: with both, it is installed`, result, [0, '^1.0.1', '1.0.1'])
    }
  }
  const WEEK = ['--minimum-release-age', '10080']
  const own = { config: { [file]: age[pm] } }
  await followHint('a cooldown in the inup config too', own, [], { minimumReleaseAge: 10080 })
  await followHint('a cooldown from the flag too', own, WEEK, {})
  if (pm === 'yarn') {
    const builtIn = { manifest: { packageManager: 'yarn@4.19.0' }, config: { [file]: '' } }
    await followHint("Yarn's built-in day and the flag", builtIn, WEEK, {})
  }

  for (const config of MEMBER_CONFIGS.filter((config) => config.pm === pm)) {
    const made = project({
      'package.json': manifest({ private: true, workspaces: ['packages/*'] }),
      [file]: config.root,
      'packages/a/package.json': manifest({
        name: 'a',
        dependencies: { plain: '^1.0.0', vuln: '1.0.0' },
      }),
      [`packages/a/${file}`]: config.member,
    })
    const { code } = await made.inup(['--apply'], join(made.dir, 'packages/a'))
    const result = [code, made.range('plain', 'packages/a/package.json')]
    same("a member's own file: inup goes by the root's", result, [0, '^1.0.0'])
  }
  return { pm, log, failed }
}

try {
  const chosen = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(VERSIONS)
  const unknown = chosen.filter((name) => !Object.hasOwn(VERSIONS, name))
  if (unknown.length > 0) throw new Error(`Unknown package manager: ${unknown.join(', ')}`)

  if (!process.env.TOOLS) {
    const args = ['install', '--prefix', tools, '--ignore-scripts', '--no-audit', '--no-fund']
    const npm = await run('npm', [...args, ...chosen.map((name) => VERSIONS[name])], root)
    if (npm.code !== 0) throw new Error(npm.stderr)
    // The one script that is needed: it puts Bun's program in its place.
    const bun = join(tools, 'node_modules/bun/install.js')
    if (chosen.includes('bun')) await run(process.execPath, [bun], dirname(bun), process.env)
  }

  for (const { pm, log, failed } of await Promise.all(chosen.map(testManager))) {
    console.log(`\n${pm}: ${failed ? 'FAILED' : 'passed'}\n${log.join('\n')}`)
    if (failed) process.exitCode = 1
  }
} finally {
  await registry.close()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}

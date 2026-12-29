// Upgrades real projects with the real npm, pnpm, Yarn and Bun, against the real registry.
//
//   pnpm build && node test/e2e/package-managers.mjs [npm|pnpm|yarn|bun ...]
//
// For each package manager: install the packed inup and start it, then upgrade a single package,
// a workspace, a project that lies in the workspace without being listed there, a member that is a
// link, and a folder that the workspace depends on. An upgrade counts only when package.json has the new range, the package manager accepts the
// lockfile as it is, and Node loads the new version.
//
// Yarn must be Corepack's (`corepack enable`): the checks are for Yarn 4, and one for Yarn 1.
import { exec } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(exec)
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CLI = process.env.INUP_CLI ?? join(REPO, 'dist/cli.js')
const OLD = '~7.5.0'

const MANAGERS = {
  npm: {
    lockfile: 'package-lock.json',
    add: 'npm install',
    install: 'npm install',
    frozen: 'npm ci',
    inup: 'npx --no-install inup',
  },
  pnpm: {
    lockfile: 'pnpm-lock.yaml',
    add: 'pnpm add',
    // Under CI=true pnpm and Yarn refuse to write a lockfile unless told to.
    install: 'pnpm install --no-frozen-lockfile',
    frozen: 'pnpm install --frozen-lockfile',
    inup: 'pnpm exec inup',
  },
  yarn: {
    lockfile: 'yarn.lock',
    add: 'yarn add',
    install: 'yarn install --no-immutable',
    frozen: 'yarn install --immutable',
    inup: 'yarn run inup',
    // Plug'n'Play has no node_modules, so only Yarn's own node finds packages.
    node: 'yarn node',
  },
  bun: {
    lockfile: 'bun.lock',
    add: 'bun add',
    install: 'bun install',
    frozen: 'bun install --frozen-lockfile',
    inup: 'bun run inup',
  },
}

async function testManager(name, root, tarball) {
  const pm = MANAGERS[name]
  const log = []
  const sh = async (cwd, command) => {
    log.push(`$ ${command}`)
    const env = { ...process.env, CI: 'true', COREPACK_ENABLE_STRICT: '0' }
    const { stdout, stderr } = await run(command, { cwd, env, timeout: 180_000 })
    log.push(stdout, stderr)
    return stdout.trim()
  }
  const check = (ok, message) => {
    if (!ok) throw new Error(message)
    log.push(`ok: ${message}`)
  }
  const project = (label, files) => {
    const dir = join(root, `${name}-${label}`)
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true })
      const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2)
      writeFileSync(join(dir, file), `${text}\n`)
    }
    // Yarn takes a folder without its lockfile for a part of whatever project is above it.
    if (name === 'yarn') writeFileSync(join(dir, 'yarn.lock'), '')
    return dir
  }
  const manifest = (fields) => ({
    version: '1.0.0',
    private: true,
    ...(name === 'yarn' && { packageManager: 'yarn@4.12.0' }),
    ...fields,
  })
  const upgrade = (cwd) => sh(cwd, `node "${CLI}" --apply --target latest`)
  const rangeIn = (dir, file, field) =>
    JSON.parse(readFileSync(join(dir, file), 'utf-8'))[field].semver
  const isNew = (range) => range !== OLD && range.startsWith('~7.')
  const checkInstall = async (dir, members) => {
    await sh(dir, pm.frozen)
    for (const member of members) {
      const version = await sh(
        join(dir, member),
        `${pm.node ?? 'node'} -p "require('semver/package.json').version"`
      )
      check(!version.startsWith('7.5.'), `${member} loads the new semver (${version})`)
    }
  }

  // Yarn 1 has the folders in its workspace that `!` excludes. The others leave them out.
  const testYarn1 = async () => {
    const packageManager = 'yarn@1.22.22'
    const workspace = project('1-workspace', {
      'package.json': {
        name: 'workspace-1',
        private: true,
        packageManager,
        workspaces: ['packages/*', '!packages/x'],
      },
      'packages/x/package.json': { name: 'x', version: '1.0.0', dependencies: { semver: OLD } },
    })
    await sh(workspace, 'yarn install')
    await upgrade(workspace)
    const range = rangeIn(workspace, 'packages/x/package.json', 'dependencies')
    check(isNew(range), `an excluded folder is upgraded with Yarn 1 (${range})`)
    const lockfile = readFileSync(join(workspace, 'yarn.lock'), 'utf-8')
    check(lockfile.includes(`semver@${range}`), 'the lockfile of the workspace has its new version')
    await sh(workspace, 'yarn install --frozen-lockfile')
  }

  const lockfileIn = (dir) => readFileSync(join(dir, pm.lockfile), 'utf-8')

  // No list of members has a folder that a dependency points at, and yet the workspace installs it.
  const testFolderDependency = async () => {
    const workspace = project('vendoring', {
      'package.json': manifest({
        name: 'vendoring',
        workspaces: ['packages/*'],
        dependencies: { vendored: 'file:./vendored' },
      }),
      ...(name === 'pnpm' && { 'pnpm-workspace.yaml': 'packages:\n  - packages/*' }),
      'packages/a/package.json': { name: 'a', version: '1.0.0' },
      'vendored/package.json': {
        name: 'vendored',
        version: '1.0.0',
        dependencies: { semver: OLD },
      },
    })
    await sh(workspace, pm.install)
    await upgrade(workspace)
    const range = rangeIn(workspace, 'vendored/package.json', 'dependencies')
    check(isNew(range), `a folder that the workspace depends on is upgraded (${range})`)
    check(!existsSync(join(workspace, 'vendored', pm.lockfile)), 'it gets no lockfile of its own')
    // Against a plain install and not the lockfile from before: Bun 1.3 does not write the new
    // range of such a folder into it.
    const written = lockfileIn(workspace)
    await sh(workspace, pm.install)
    check(lockfileIn(workspace) === written, 'the lockfile is what a plain install leaves')
    await sh(workspace, pm.frozen)
  }

  // Bun before 1.4 takes a folder for a member although `!` with such a pattern excludes it. Its
  // lockfile says so, also in a fresh checkout, where nothing else does.
  const testBunExclusion = async () => {
    const member = 'packages/a/test/fix'
    const workspace = project('excluding', {
      'package.json': manifest({
        name: 'excluding',
        workspaces: ['packages/**', '!**/test/**'],
      }),
      'packages/a/package.json': { name: 'a', version: '1.0.0' },
      [`${member}/package.json`]: { name: 'fix', version: '1.0.0', dependencies: { semver: OLD } },
    })
    await sh(workspace, pm.install)
    for (const folder of ['.', 'packages/a', member]) {
      rmSync(join(workspace, folder, 'node_modules'), { recursive: true, force: true })
    }
    const before = lockfileIn(workspace)
    await upgrade(workspace)
    const range = rangeIn(workspace, `${member}/package.json`, 'dependencies')
    check(isNew(range), `an excluded folder is upgraded (${range})`)
    if (before.includes(`"${member}"`)) {
      const isWritten = !lockfileIn(workspace).includes(`"semver": "${OLD}"`)
      check(isWritten, 'a lockfile that names it has its new version')
    } else {
      check(lockfileIn(workspace) === before, 'a lockfile that leaves it out stays as it is')
    }
    check(!existsSync(join(workspace, member, pm.lockfile)), 'it gets no lockfile of its own')
    await sh(workspace, pm.frozen)
  }

  try {
    const packed = project('packed', { 'package.json': manifest({ name: 'packed' }) })
    // Relative: `yarn add` takes C:\… for the name of a package.
    await sh(packed, `${pm.add} ../${tarball}`)
    const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf-8'))
    const started = await sh(packed, `${pm.inup} --version`)
    check(started.endsWith(version), `the packed inup starts (${started})`)

    const single = project('single', {
      'package.json': manifest({ name: 'single', dependencies: { semver: OLD } }),
    })
    await sh(single, pm.install)
    await upgrade(single)
    const range = rangeIn(single, 'package.json', 'dependencies')
    check(isNew(range), `the single package is upgraded (${range})`)
    await checkInstall(single, ['.'])

    // pnpm reads the workspace, and here also one member's version, from its own file.
    const catalog = name === 'pnpm'
    const workspace = project('workspace', {
      'package.json': manifest({ name: 'workspace', workspaces: ['packages/*'] }),
      'packages/a/package.json': {
        name: 'a',
        version: '1.0.0',
        dependencies: { semver: OLD },
      },
      'packages/b/package.json': {
        name: 'b',
        version: '1.0.0',
        devDependencies: { semver: catalog ? 'catalog:' : OLD },
      },
      ...(catalog && {
        'pnpm-workspace.yaml': `packages:\n  - packages/*\ncatalog:\n  semver: ${OLD}`,
      }),
    })
    await sh(workspace, pm.install)

    // Started in a member, inup upgrades that member and installs from the workspace root.
    await upgrade(join(workspace, 'packages/a'))
    const a = rangeIn(workspace, 'packages/a/package.json', 'dependencies')
    check(isNew(a), `member a is upgraded from its own folder (${a})`)
    check(
      !existsSync(join(workspace, 'packages/a', pm.lockfile)),
      'member a gets no lockfile of its own'
    )
    await checkInstall(workspace, ['packages/a'])

    await upgrade(workspace)
    const b = rangeIn(workspace, 'packages/b/package.json', 'devDependencies')
    if (catalog) {
      const yaml = readFileSync(join(workspace, 'pnpm-workspace.yaml'), 'utf-8')
      const entry = /semver: (.*)/.exec(yaml)[1]
      check(b === 'catalog:', 'member b still points at the catalog')
      check(isNew(entry), `the catalog entry is upgraded (${entry})`)
    } else {
      check(isNew(b), `member b is upgraded from the root (${b})`)
    }
    await checkInstall(workspace, ['packages/a', 'packages/b'])

    // In folders of the workspace that it doesn't list: a project that is installed by itself, and
    // a template, which never was and doesn't get any files.
    const own = project('workspace/examples/own', {
      'package.json': manifest({ name: 'own', dependencies: { semver: OLD } }),
    })
    await sh(own, name === 'pnpm' ? `${pm.install} --ignore-workspace` : pm.install)
    const template = project('workspace/templates/new', {
      'package.json': manifest({ name: 'new', dependencies: { semver: OLD } }),
    })
    rmSync(join(template, pm.lockfile), { force: true })
    const lockfile = readFileSync(join(workspace, pm.lockfile), 'utf-8')
    await upgrade(workspace)
    const nested = rangeIn(own, 'package.json', 'dependencies')
    check(isNew(nested), `a project that the workspace does not list is upgraded (${nested})`)
    const isUntouched = readFileSync(join(workspace, pm.lockfile), 'utf-8') === lockfile
    check(isUntouched, 'the lockfile of the workspace stays as it is')
    await checkInstall(own, ['.'])
    const fromTemplate = rangeIn(template, 'package.json', 'dependencies')
    check(isNew(fromTemplate), `a template is upgraded (${fromTemplate})`)
    check(readdirSync(template).join() === 'package.json', 'no install adds files to the template')

    // The workspace lists the link and not the folder, which is where inup finds the package.json.
    const linked = project('workspace/src/linked', {
      'package.json': { name: 'linked', version: '1.0.0', dependencies: { semver: OLD } },
    })
    rmSync(join(linked, pm.lockfile), { force: true })
    symlinkSync(linked, join(workspace, 'packages/linked'), 'junction')
    await sh(workspace, pm.install)
    await upgrade(workspace)
    const ofLink = rangeIn(linked, 'package.json', 'dependencies')
    check(isNew(ofLink), `a member that is a link is upgraded (${ofLink})`)
    check(!existsSync(join(linked, pm.lockfile)), 'it gets no lockfile of its own')
    await sh(workspace, pm.frozen)
    log.push('ok: the lockfile of the workspace has its new version')

    await testFolderDependency()
    if (name === 'bun') await testBunExclusion()
    if (name === 'yarn') await testYarn1()
    return { name, log }
  } catch (error) {
    return { name, log: [...log, error.stdout ?? '', error.stderr ?? ''], error }
  }
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(MANAGERS)
const unknown = names.filter((name) => !Object.hasOwn(MANAGERS, name))
if (unknown.length > 0) {
  console.error(`Unknown package manager: ${unknown.join(', ')}`)
  process.exit(1)
}

// Outside the repo, or the package managers would take the projects for parts of it.
const root = mkdtempSync(join(tmpdir(), 'inup-e2e-'))
try {
  const { stdout } = await run(`npm pack --ignore-scripts --silent --pack-destination "${root}"`, {
    cwd: REPO,
  })
  const tarball = stdout.trim().split('\n').at(-1)
  const results = await Promise.all(names.map((name) => testManager(name, root, tarball)))
  for (const { name, log, error } of results) {
    console.log(`\n${name}: ${error ? 'FAILED' : 'passed'}`)
    const lines = error ? log : log.filter((line) => line.startsWith('ok: '))
    console.log(lines.filter(Boolean).join('\n'))
    if (error) console.log(`FAILED: ${error.message}`)
  }
  if (results.some(({ error }) => error)) process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}

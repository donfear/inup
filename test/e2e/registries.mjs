// Asks real package managers which registry they go to, and expects the one that inup goes to.
//
//   node test/e2e/registries.mjs [part of a row's name]
//
// The configs are the rows of test/fixtures/private-registry-rows.ts that name the version of a
// package manager. Where a row says what gets installed, that is compared instead. Their
// registries are folders of a server on this machine, and all other requests end at a proxy that
// refuses them. TOOLS=<folder> takes the package managers from there.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { BOTH, ROWS } from '../fixtures/private-registry-rows.ts'
import { tarball } from '../helpers/local-registry.mjs'

const PUBLIC = 'https://registry.npmjs.org/'
const AT_ONCE = 4

const rows = Object.entries(ROWS).flatMap(([group, all]) =>
  all.flatMap((row) => {
    const manifest = row.files['work/package.json'] ?? row.files['app/package.json']
    const named = manifest?.packageManager?.split('@')
    // A row without one says which versions of pnpm may be the installed one.
    const tried = named ? [named] : (row.installed ?? []).map((version) => ['pnpm', version])
    return tried.flatMap(([name, version]) => {
      const title = `${name}@${version}: ${group}: ${row.name}`
      // Where a row expects a warning, inup is stricter than some of them.
      const counts = row.toolStops || (!row.warns && !row.unlikeTheTool)
      return counts && title.includes(process.argv[2] ?? '')
        ? [{ ...row, title, name, version }]
        : []
    })
  })
)

const root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-registries-')))
const tools = process.env.TOOLS ?? join(root, 'tools')
const folderOf = ({ name, version }) => join(tools, 'node_modules', `${name}-${version}`)
if (!process.env.TOOLS) {
  const packages = rows.map(({ name, version }) => {
    const isNewYarn = name === 'yarn' && !version.startsWith('1.')
    return `${name}-${version}@npm:${isNewYarn ? '@yarnpkg/cli-dist' : name}@${version}`
  })
  mkdirSync(tools)
  writeFileSync(join(tools, 'package.json'), '{ "private": true }')
  const flags = ['--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tools]
  execFileSync('npm', ['install', ...flags, ...new Set(packages)], { stdio: 'inherit' })
  // Puts the program for this machine in its place.
  const buns = new Set(rows.filter(({ name }) => name === 'bun').map(folderOf))
  for (const cwd of buns) execFileSync(process.execPath, ['install.js'], { cwd, stdio: 'inherit' })
}

function commandOf({ name, version, installs }) {
  const folder = folderOf({ name, version })
  const script = (path) => [process.execPath, join(folder, path)]
  if (name === 'npm') return [...script('bin/npm-cli.js'), 'install', '--package-lock-only']
  if (name === 'yarn') return [...script('bin/yarn.js'), 'install']
  if (name === 'bun') return [join(folder, 'bin/bun.exe'), 'install', '--no-save']
  const pnpm = script(Number.parseInt(version, 10) < 11 ? 'bin/pnpm.cjs' : 'bin/pnpm.mjs')
  if (installs) return [...pnpm, 'install']
  // An install does nothing in a project that its workspace does not list.
  return [...pnpm, 'update', '--lockfile-only']
}

const listen = (server) =>
  new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)))

/** What a registry says about a package with these versions. */
function packument(name, published, address) {
  const time = '2020-01-01T00:00:00.000Z'
  const versions = published.map((version) => {
    const file = tarball(name, version)
    const dist = {
      tarball: `${address}/-/x-${version}.tgz`,
      integrity: `sha512-${createHash('sha512').update(file).digest('base64')}`,
      shasum: createHash('sha1').update(file).digest('hex'),
    }
    return [version, { name, version, dist }]
  })
  return {
    name,
    'dist-tags': { latest: published.at(-1) },
    time: {
      modified: time,
      created: time,
      ...Object.fromEntries(published.map((v) => [v, time])),
    },
    versions: Object.fromEntries(versions),
  }
}

/**
 * Runs the package manager of a row, and has where it asked for what, what it installed where the
 * row is about that, and what it printed.
 */
async function ask(row) {
  const asked = {}
  const note = (registry, name) => {
    asked[registry] = [...new Set([...(asked[registry] ?? []), name])].sort()
  }
  let published = row.installs?.length === 1 ? ['1.0.0', '1.9.0'] : ['1.0.0']
  const askedTheOthers = () =>
    Object.entries(expectedOf(row)).every(
      ([registry, names]) =>
        registry === 'PUBLIC' || names.every((name) => asked[registry]?.includes(name))
    )
  const server = createServer((request, response) => {
    const [, host, rest] = /^\/([^/]+)\/([^?]*)/.exec(decodeURIComponent(request.url))
    const [, asksFor = rest, version] = /^(.*)\/-\/x-([^/]+)\.tgz$/.exec(rest) ?? []
    // The package is at the end. What stands before it is the path of the registry.
    const [, path, name] = /^(.*?)((?:@[^/]+\/)?[^/]*)$/.exec(asksFor)
    if (version) return response.end(tarball(name, version))
    response.setHeader('content-type', 'application/json')
    // They look for a newer version of themselves as well.
    if (BOTH.includes(name)) note(`${host}/${path}`, name)
    const address = `http://${request.headers.host}/${host}/${path}${name}`
    response.end(JSON.stringify(packument(name, published, address)))
  })
  const proxy = createServer((_request, response) => response.writeHead(502).end())
  proxy.on('connect', (request, socket) => {
    socket.on('error', () => {})
    // Which packages it is about is encrypted.
    if (/^registry\.(npmjs\.org|yarnpkg\.com):/.test(request.url)) note('PUBLIC', '?')
    // One refusal ends the run of some of them, so it waits for what the others are to be asked.
    const refuse = () => socket.end('HTTP/1.1 502 Refused\r\n\r\n')
    const latest = Date.now() + 5_000
    const wait = () => (askedTheOthers() || Date.now() > latest ? refuse() : setTimeout(wait, 20))
    wait()
  })
  const port = await listen(server)
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`

  const folder = mkdtempSync(join(root, 'row-'))
  const local = (text) =>
    text
      .replaceAll(PUBLIC, '<public>')
      .replace(/https:\/\/([\w.]+\.example)/g, `http://127.0.0.1:${port}/$1`)
      .replaceAll('<public>', PUBLIC)
      .replaceAll('<root>', folder)
  const top = row.dir ? 'work' : 'app'
  const isNewYarn = row.name === 'yarn' && !row.version.startsWith('1.')
  const files = { 'home/.npmrc': '', ...(isNewYarn && { [`${top}/yarn.lock`]: '' }), ...row.files }
  for (const [path, content] of Object.entries(files)) {
    const file = join(folder, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, local(typeof content === 'string' ? content : JSON.stringify(content)))
  }

  const [command, ...args] = commandOf(row)
  let output = ''
  const run = async () => {
    const child = spawn(command, args, {
      cwd: join(folder, row.dir ?? 'app'),
      env: {
        PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
        HOME: join(folder, 'home'),
        PREFIX: join(folder, 'node'),
        TMPDIR: folder,
        HTTPS_PROXY: proxyUrl,
        NO_PROXY: '127.0.0.1',
        npm_config_ignore_scripts: 'true',
        npm_config_fetch_retries: '0',
        pnpm_config_fetch_retries: '0',
        pnpm_config_pm_on_fail: 'ignore',
        npm_config_manage_package_manager_versions: 'false',
        BUN_CONFIG_HTTP_RETRY_COUNT: '0',
        YARN_IGNORE_PATH: '1',
        ...(isNewYarn && {
          YARN_HTTPS_PROXY: proxyUrl,
          YARN_HTTP_RETRY: '0',
          YARN_UNSAFE_HTTP_WHITELIST: '127.0.0.1',
          YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
          YARN_ENABLE_SCRIPTS: 'false',
          YARN_ENABLE_TELEMETRY: 'false',
        }),
        ...Object.fromEntries(
          Object.entries(row.env ?? {}).map(([key, value]) => [key, local(value)])
        ),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    })
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (text) => {
        output += text
      })
    }
    await new Promise((done, fail) => child.on('error', fail).on('close', done))
  }
  await run()
  const installed = row.installs && [secretOf(folder, row)]
  if (row.installs?.length === 2) {
    // As after `inup --apply`: a newer version is out, and another range of the project is raised.
    published = ['1.0.0', '1.9.0']
    const manifest = join(folder, row.dir, 'package.json')
    const { dependencies, ...others } = JSON.parse(readFileSync(manifest, 'utf8'))
    const raised = { ...others, dependencies: { ...dependencies, tools: '^1.9.0' } }
    writeFileSync(manifest, JSON.stringify(raised))
    await run()
    installed.push(secretOf(folder, row))
  }
  for (const each of [server, proxy]) {
    each.closeAllConnections()
    each.close()
  }
  return { asked, installed, output }
}

/** What the project has of its dependency on the member: `link`, or the version of a copy. */
function secretOf(folder, row) {
  const manifest = join(folder, row.dir, 'node_modules', BOTH[0], 'package.json')
  try {
    const at = realpathSync(manifest)
    if (at === join(folder, 'work/packages/secret/package.json')) return 'link'
    return JSON.parse(readFileSync(at, 'utf8')).version
  } catch {
    return 'nothing'
  }
}

/** What a row expects, in the words of `ask`. */
const expectedOf = ({ asked }) =>
  Object.fromEntries(
    Object.entries(asked).map(([registry, names]) => {
      if (registry === PUBLIC) return ['PUBLIC', ['?']]
      const { host, pathname } = new URL(registry)
      return [`${host}${pathname}`, names]
    })
  )
const sorted = (asked) => JSON.stringify(Object.entries(asked).sort())

/** What the package manager did and what the row expects, and words for both. */
function compare(row, { asked, installed }) {
  if (!row.installs) {
    const expected = sorted(expectedOf(row))
    const got = sorted(asked)
    return { passed: got === expected, words: `asked ${got}, inup asks ${expected}` }
  }
  const expected = row.installs.join(', then ')
  const got = installed.join(', then ')
  return { passed: got === expected, words: `installed ${got}, expected ${expected}` }
}

let failures = 0
const waiting = [...rows]
await Promise.all(
  Array.from({ length: AT_ONCE }, async () => {
    for (let row = waiting.shift(); row; row = waiting.shift()) {
      const result = await ask(row)
      const { passed, words } = compare(row, result)
      console.log(`${passed ? 'ok    ' : 'FAILED'} ${row.title}`)
      if (row.installs || !passed) console.log(`       ${words}`)
      if (passed) continue
      failures++
      console.log(result.output)
    }
  })
)
rmSync(root, { recursive: true, force: true, maxRetries: 5 })
console.log(`${rows.length - failures} of ${rows.length} rows agree`)
process.exitCode = failures || !rows.length ? 1 : 0

// Starts the built CLI as a script of real package managers, which pass their own settings on to it.
//
//   pnpm build && node test/e2e/run-scripts.mjs
//
// Yarn 1 and pnpm 9 and 10 pass on their default registry as if somebody had chosen it. The project
// or the user names another one here, and that is the only one that may hear of the package. All
// requests of inup go to a local server, so a failure tells nobody its name, either. The settings
// themselves are rows in test/fixtures/private-registry-rows.ts; this notices when they change.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const CLI = process.env.INUP_CLI ?? join(REPO, 'dist/cli.js')
const PRELOAD = join(REPO, 'test/helpers/redirect-requests.cjs')
const COMPANY = 'https://npm.company.example'
const UNUSABLE_LINE = 'a registry beside a line with a variable that is not set'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-run-')))
const tools = join(root, 'tools')
mkdirSync(tools)
writeFileSync(join(tools, 'package.json'), '{ "private": true }')
execFileSync(
  'npm',
  ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tools].concat(
    ['yarn@1', 'pnpm-9@npm:pnpm@9', 'pnpm-10@npm:pnpm@10'] // each in a folder of its own
  ),
  { stdio: 'inherit' }
)
const modules = join(tools, 'node_modules')
const MANAGERS = {
  npm: ['npm'],
  'Yarn 1': [process.execPath, join(modules, 'yarn/bin/yarn.js')],
  'pnpm 9': [process.execPath, join(modules, 'pnpm-9/bin/pnpm.cjs')],
  'pnpm 10': [process.execPath, join(modules, 'pnpm-10/bin/pnpm.cjs')],
}

const CASES = {
  'a registry of the project': { 'app/.npmrc': `registry=${COMPANY}/\n` },
  'a registry of the user': { 'home/.npmrc': `registry=${COMPANY}/\n` },
  'a registry of the machine for the scope': {
    'node/etc/npmrc': `@acme:registry=${COMPANY}/\n`,
  },
  [UNUSABLE_LINE]: { 'app/.npmrc': `registry=${COMPANY}/\nemail=\${INUP_TEST_UNSET}\n` },
}

let asked = new Set()
const server = createServer((request, response) => {
  asked.add(new URL(String(request.headers['x-test-origin'])).origin)
  request.resume().on('end', () => {
    response.setHeader('content-type', 'application/json')
    response.end(
      request.method === 'POST'
        ? '{}'
        : '{"dist-tags":{"latest":"2.0.0"},"versions":{"1.0.0":{},"2.0.0":{}}}'
    )
  })
})
await new Promise((done) => server.listen(0, '127.0.0.1', done))

let failures = 0
for (const [title, files] of Object.entries(CASES)) {
  for (const [name, [command, ...args]] of Object.entries(MANAGERS)) {
    // Yarn itself stops there, before it runs anything.
    if (name === 'Yarn 1' && title === UNUSABLE_LINE) continue
    const folder = mkdtempSync(join(root, 'case-'))
    const write = (path, text) => {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
    write('home/.npmrc', '')
    write(
      'app/package.json',
      JSON.stringify({
        name: 'app',
        scripts: { inup: `node --require "${PRELOAD}" "${CLI}" --json --no-native` },
        dependencies: { '@acme/secret': '^1.0.0' },
      })
    )
    for (const [path, text] of Object.entries(files)) write(path, text)

    asked = new Set()
    let output = ''
    const code = await new Promise((done, fail) => {
      const child = spawn(command, [...args, 'run', 'inup'], {
        cwd: join(folder, 'app'),
        env: {
          PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
          HOME: join(folder, 'home'),
          PREFIX: join(folder, 'node'),
          XDG_CACHE_HOME: folder,
          TEST_PORT: String(server.address().port),
        },
      })
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', (text) => {
          output += text
        })
      }
      child.on('error', fail)
      child.on('close', done)
    })
    const passed = code === 0 && [...asked].join() === COMPANY && !output.includes('REFUSED')
    console.log(`${passed ? 'ok    ' : 'FAILED'} ${name}: ${title}`)
    if (passed) continue
    failures++
    console.log(`       exit ${code}, asked: ${[...asked].join(', ') || 'nobody'}\n${output}`)
  }
}
server.closeAllConnections()
server.close()
rmSync(root, { recursive: true, force: true })
process.exitCode = failures ? 1 : 0

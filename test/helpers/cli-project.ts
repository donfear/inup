import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { bundleCli } from '../../scripts/build-cli.mjs'
import { type AdvisoryEndpointOptions, advisoryEndpoint, type Hole } from './advisory-endpoint'
import { fractionOf } from './shuffled-disk.cjs'

/** What the registry has of a package: its versions, newest first, each with its own metadata. */
export type RegistryPackage = Record<string, { hoursOld?: number; [field: string]: unknown }>

export interface RunOptions extends AdvisoryEndpointOptions {
  /** Relative to the project. */
  cwd?: string
  env?: Record<string, string>
  /**
   * The disk and the registry answer in another order for every number: each file, folder, lookup
   * and audit takes a time of its own.
   */
  answerOrder?: number
}

const SHUFFLED_DISK = join(__dirname, 'shuffled-disk.cjs')

/**
 * npm for a project whose packages have no code: it "installs" the lowest version that each range
 * allows, or the one in `npm-locked.json`, as with a lockfile; null there leaves nothing in
 * node_modules, as Yarn Plug'n'Play does. A manifest with the text in `npm-refuses` can't be installed.
 */
const FAKE_NPM = `
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const manifest = readFileSync('package.json', 'utf-8')
if (existsSync('npm-refuses') && manifest.includes(readFileSync('npm-refuses', 'utf-8').trim())) {
  console.error('npm error code ERESOLVE')
  process.exit(1)
}
const locked = existsSync('npm-locked.json') ? JSON.parse(readFileSync('npm-locked.json', 'utf-8')) : {}
for (const [name, range] of Object.entries(JSON.parse(manifest).dependencies ?? {})) {
  if (locked[name] === null) continue
  mkdirSync('node_modules/' + name, { recursive: true })
  const version = locked[name] ?? range.replace(/^[^0-9]+/, '')
  writeFileSync('node_modules/' + name + '/package.json', JSON.stringify({ name, version }))
}
`

/**
 * The built CLI, as people run it, in a project of its own, with an npm registry on this machine.
 * Nothing in inup is replaced: what a test reads is what a terminal shows and what is on the disk.
 */
export async function createCliProject(
  packages: Record<string, RegistryPackage>,
  holes: Record<string, Hole[]> = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'inup-cli-'))
  const root = join(dir, 'project')
  const cli = await bundleCli({ outdir: join(dir, 'bin') })
  let advisories = advisoryEndpoint(holes)
  let order: number | undefined

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const path = decodeURIComponent(String(request.url).slice(1))
    if (order !== undefined) {
      const body = Buffer.concat(chunks).toString('base64')
      const delay = fractionOf(`${order} ${path} ${body}`) * 40
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
    if (path.endsWith('/security/advisories/bulk')) {
      const raw = Buffer.concat(chunks)
      const body = String(raw[0] === 0x1f ? gunzipSync(raw) : raw)
      const answer = await advisories.fetch(path, { body })
      response.writeHead(answer.status, { 'content-type': 'application/json' })
      response.end(await answer.text())
      return
    }
    const name = Object.keys(packages).find((one) => path === one || path.startsWith(`${one}/`))
    if (!name) {
      response.writeHead(404).end('{}')
      return
    }
    const listed = Object.entries(packages[name])
    const versions = Object.fromEntries(
      listed.map(([version, { hoursOld: _, ...metadata }]) => [
        version,
        { name, version, ...metadata },
      ])
    )
    const published = ([version, { hoursOld = 9999 }]: (typeof listed)[number]) => [
      version,
      new Date(Date.now() - hoursOld * 3_600_000).toISOString(),
    ]
    const packument = {
      name,
      'dist-tags': { latest: listed[0][0] },
      versions,
      time: Object.fromEntries(listed.map(published)),
    }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify(versions[path.slice(name.length + 1)] ?? packument))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const write = (path: string, content: unknown) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2))
    return file
  }
  const bin = join(dir, 'fake-npm')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm.js'), FAKE_NPM)
  // For a project with `packageManager: pnpm`, pnpm does the same.
  for (const name of ['npm', 'pnpm']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nexec node "$(dirname "$0")/npm.js" "$@"\n')
    writeFileSync(join(bin, `${name}.cmd`), '@node "%~dp0npm.js" %*\r\n')
    chmodSync(join(bin, name), 0o755)
  }

  return {
    dir,
    root,
    registry,
    write,
    read: (path: string) => readFileSync(join(root, path), 'utf-8'),

    /** Starts over with an npm project that has these files. */
    reset(files: Record<string, unknown>) {
      rmSync(root, { recursive: true, force: true })
      write('.npmrc', `registry=${registry}/\n`)
      write('package-lock.json', '{}\n')
      for (const [path, content] of Object.entries(files)) write(path, content)
    },

    /** `asked` has the body of each advisory request. */
    async inup(args: string[], { cwd = '.', env = {}, answerOrder, ...endpoint }: RunOptions = {}) {
      advisories = advisoryEndpoint(holes, endpoint)
      order = answerOrder
      const disk: Record<string, string> =
        answerOrder === undefined
          ? {}
          : {
              NODE_OPTIONS: `--require=${JSON.stringify(SHUFFLED_DISK)}`,
              TEST_DISK_ORDER: String(answerOrder),
            }
      const home = join(dir, 'home')
      const homes = { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home }
      const xdg = { XDG_CACHE_HOME: home, XDG_CONFIG_HOME: home }
      const PATH = [bin, process.env.PATH].join(delimiter)
      const child = spawn(process.execPath, [cli, ...args, '--no-native'], {
        cwd: join(root, cwd),
        env: { ...process.env, ...homes, ...xdg, ...disk, PATH, NO_COLOR: '1', CI: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const printed = { stdout: '', stderr: '' }
      child.stdout.setEncoding('utf-8').on('data', (text) => {
        printed.stdout += text
      })
      child.stderr.setEncoding('utf-8').on('data', (text) => {
        printed.stderr += text
      })
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject).on('close', resolve)
      })
      return { ...printed, exitCode, asked: advisories.asked }
    },

    async close() {
      await new Promise((resolve) => server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

export type CliProject = Awaited<ReturnType<typeof createCliProject>>

/** The lines under a heading of an `--agent` report, up to the next one. */
export function sectionOf(report: string, title: string): string | undefined {
  return report
    .split('\n## ')
    .find((part) => part.startsWith(`${title}\n`))
    ?.split('\n')
    .slice(2)
    .join('\n')
    .trimEnd()
}

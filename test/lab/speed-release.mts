/**
 * Installs the release that the speed is compared with, as somebody who installs inup gets it, with
 * its native core beside it. npm that can't be reached says nothing about the change: after a few
 * tries the job goes on without measuring, and says so wherever it is looked at. Not for a release,
 * which can wait: with FOR_RELEASE=true that ends the job.
 *
 *   node test/lab/speed-release.mts <folder> [--wait <ms>]
 *
 * RELEASE names the version, the latest when empty. HEAD_VERSION installs a second one, to be
 * measured instead of this commit. They go into <folder>/release and <folder>/head.
 *
 * Exit code 0: installed, with RELEASE in GITHUB_ENV, or npm failed, with SPEED_SKIPPED=true in it.
 * 2: what npm gave can't be used, or npm failed for a release.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { isMain, notMeasured } from './main.mts'

const TRIES = 3

class NpmFailed extends Error {}

/** What npm printed. An empty answer is no answer. */
async function npm(args: string[], waitMs: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const run = spawnSync('npm', args, { encoding: 'utf8' })
    if (run.status === 0 && (args[0] !== 'view' || run.stdout.trim())) return run.stdout.trim()
    if (attempt === TRIES) {
      throw new NpmFailed(`npm ${args.join(' ')}\n${run.stderr ?? run.error?.message}`)
    }
    await sleep(waitMs * attempt)
  }
}

async function install(version: string, folder: string, waitMs: number): Promise<void> {
  const { platform, arch } = process
  const native = `inup-${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}`
  const flags = ['--ignore-scripts', '--no-audit', '--no-fund']
  await npm(
    ['install', '--prefix', folder, ...flags, `inup@${version}`, `${native}@${version}`],
    waitMs
  )
  const from = join(folder, 'node_modules', native)
  const cores = existsSync(from) ? readdirSync(from).filter((name) => name.endsWith('.node')) : []
  if (cores.length === 0) throw new Error(`${native}@${version} has no native core`)
  // Where every release loads one from, also those that were installed without.
  const to = join(folder, 'node_modules', 'inup', 'native', 'out')
  mkdirSync(to, { recursive: true })
  for (const core of cores) copyFileSync(join(from, core), join(to, core))
}

/** A line in a file that the job reads, where there is one. */
const append = (file: string | undefined, text: string) => {
  if (file) appendFileSync(file, text)
}

async function main(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { wait: { type: 'string', default: '15000' } },
  })
  if (positionals.length !== 1) throw new Error('node speed-release.mts <folder> [--wait <ms>]')
  const folder = resolve(positionals[0])
  const waitMs = Number(values.wait)
  const { RELEASE, HEAD_VERSION, FOR_RELEASE, GITHUB_ENV, GITHUB_STEP_SUMMARY } = process.env
  try {
    const release = RELEASE || (await npm(['view', 'inup', 'version'], waitMs))
    await install(release, join(folder, 'release'), waitMs)
    if (HEAD_VERSION) await install(HEAD_VERSION, join(folder, 'head'), waitMs)
    append(GITHUB_ENV, `RELEASE=${release}\n`)
  } catch (error) {
    if (!(error instanceof NpmFailed) || FOR_RELEASE === 'true') throw error
    const why = `The speed of this change was NOT checked: npm failed ${TRIES} times.`
    console.log(`::warning title=Speed NOT checked::${why}`)
    console.error(error.message)
    append(GITHUB_STEP_SUMMARY, `## Speed\n\n${why}\n\n\`\`\`\n${error.message}\n\`\`\`\n`)
    append(GITHUB_ENV, 'SPEED_SKIPPED=true\n')
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch(notMeasured)
}

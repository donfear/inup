/**
 * Builds the native core of two trees of the repository, each from its own sources, into their
 * `native/out`. A core is kept under the hash of the `native/` it was built from, and built once.
 *
 *   node test/lab/speed-cores.mts <folder for the cores> <tree before> <this tree>
 *
 * Exit code 0: both trees have their core. 2: they don't.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isMain } from './main.mts'

const addonsIn = (folder: string) =>
  existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('.node')) : []

function copyAddons(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const name of addonsIn(from)) copyFileSync(join(from, name), join(to, name))
}

export function buildCores(cores: string, before: string, after: string): void {
  const trees = [before, after].map((tree) => {
    const hash = execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD:native'], { encoding: 'utf8' })
    return { tree, hash: hash.trim() }
  })
  for (const { tree, hash } of trees) {
    const kept = join(cores, hash)
    const out = join(tree, 'native', 'out')
    rmSync(out, { recursive: true, force: true })
    if (addonsIn(kept).length > 0) {
      copyAddons(kept, out)
      continue
    }
    // A target folder of its own: cargo goes by the times of the files, so in a shared one it takes
    // what it built for the other tree when this one's sources are older on disk than that.
    execFileSync('pnpm', ['native:build'], {
      cwd: tree,
      stdio: 'inherit',
      env: { ...process.env, CARGO_TARGET_DIR: resolve(tree, 'native', 'target') },
    })
    if (addonsIn(out).length === 0) throw new Error(`${tree}: the build left no core`)
    copyAddons(out, kept)
  }
}

if (isMain(import.meta.url)) {
  try {
    const [cores, before, after] = process.argv.slice(2).map((path) => resolve(path))
    if (!after)
      throw new Error('node speed-cores.mts <folder for the cores> <tree before> <this tree>')
    buildCores(cores, before, after)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 2
  }
}

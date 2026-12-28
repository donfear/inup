import { join } from 'node:path'
import { findUp } from './fs/find-up'
import { readOptionalFile } from './fs/io'
import type { PackageJson, PackageManager } from './types'

/*
 * Which version of its package manager a project uses, as far as its files tell. A file that can't be
 * read tells nothing. Whoever asks about many projects passes a `read` that remembers what it has read.
 */

/** The version in `packageManager` of the package.json in `dir`, when that names `name`. */
export function declaredVersion(
  dir: string,
  name: PackageManager,
  read = readOptionalFile
): string | undefined {
  try {
    const manifest = read<PackageJson>(join(dir, 'package.json'), 'JSON', JSON.parse)
    const declared = /^(\w+)@(\d.*)/.exec(manifest?.packageManager ?? '')
    return declared?.[1] === name ? declared[2] : undefined
  } catch {
    return undefined
  }
}

/** The major version that the files in `dir` name. The format of a yarn.lock tells it, too. */
export function majorVersion(
  dir: string,
  name: PackageManager,
  read = readOptionalFile
): number | undefined {
  const declared = declaredVersion(dir, name, read)
  if (declared) return Number.parseInt(declared, 10)
  if (name !== 'yarn') return undefined
  try {
    return read<number>(join(dir, 'yarn.lock'), 'text', yarnOfLockfile) ?? undefined
  } catch {
    return undefined
  }
}

const yarnOfLockfile = (text: string) =>
  text ? (text.includes('# yarn lockfile v1') ? 1 : 2) : undefined

/** The major version of Yarn in `dir`, which the files above it may name as well. */
export function yarnVersion(dir: string, read = readOptionalFile): number | undefined {
  return findUp(dir, (folder) => majorVersion(folder, 'yarn', read))
}

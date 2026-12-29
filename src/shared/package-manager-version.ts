import { join } from 'node:path'
import semver from 'semver'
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

/**
 * The version of `name` that the files in `dir` name: `packageManager`, and for Yarn also the format
 * of the yarn.lock, which tells only 1, 2 (or 3) and 4 apart.
 */
export function usedVersion(
  dir: string,
  name: PackageManager,
  read = readOptionalFile
): string | undefined {
  const declared = declaredVersion(dir, name, read)
  if (declared) return semver.coerce(declared)?.version
  if (name !== 'yarn') return undefined
  try {
    return read<string>(join(dir, 'yarn.lock'), 'text', yarnOfLockfile) ?? undefined
  } catch {
    return undefined
  }
}

function yarnOfLockfile(text: string): string | undefined {
  if (!text) return undefined
  if (text.includes('# yarn lockfile v1')) return '1.0.0'
  const format = /^__metadata:\s+version: (\d+)/m.exec(text)?.[1]
  return Number(format) >= 7 ? '4.0.0' : '2.0.0'
}

/** The major version of Yarn in `dir`, which the files above it may name as well. */
export function yarnVersion(dir: string, read = readOptionalFile): number | undefined {
  return findUp(dir, (folder) => {
    const version = usedVersion(folder, 'yarn', read)
    return version === undefined ? undefined : Number.parseInt(version, 10)
  })
}

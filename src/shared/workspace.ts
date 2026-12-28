import { existsSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { findUp } from './fs/find-up'
import { readOptionalFile, type UnreadableFileError } from './fs/io'
import { realFolder } from './fs/paths'
import { yarnVersion } from './package-manager-version'
import { loadYaml, PNPM_WORKSPACE_FILE } from './pnpm-catalogs'
import type { PackageManager } from './types'

/*
 * Whose workspace a project belongs to. This decides whose `.npmrc` counts and where the install runs,
 * so it is as strict as the package managers: a project that only lies in the folder of a workspace is
 * none of its members, and a member stays one when it is a repository of its own. Lockfiles don't
 * matter.
 *
 * Whoever asks about many projects passes a `read` that remembers what it has read.
 */

export interface PnpmWorkspace {
  root: string
  /** Whether the workspace lists the project as one of its members. */
  lists: boolean
  /** Why nobody can tell. */
  unreadable?: UnreadableFileError
}

/**
 * The workspace at or above the project in `dir` that pnpm sees: the nearest pnpm-workspace.yaml,
 * looked for from `start` upward.
 */
export function findPnpmWorkspace(
  dir: string,
  read = readOptionalFile,
  start = dir
): PnpmWorkspace | null {
  const found = findUp<PnpmWorkspace>(start, (root) => {
    const file = join(root, PNPM_WORKSPACE_FILE)
    if (!existsSync(file)) return undefined
    try {
      const yaml = read<{ packages?: unknown }>(file, 'YAML', loadYaml().parse)
      return { root, lists: lists(yaml?.packages, root, dir, 'pnpm') }
    } catch (error) {
      return { root, lists: false, unreadable: error as UnreadableFileError }
    }
  })
  return found ?? null
}

export interface ListingRoot {
  /** The nearest folder above whose package.json lists the project in `workspaces`. */
  root?: string
  /** Whether a package.json above has `workspaces` at all, listing the project or not. */
  isInside: boolean
  /** The package.json files before it that can't be read. One of them may list the project, too. */
  unreadable: UnreadableFileError[]
}

/** The workspace of the project in `dir` for the package managers that read `workspaces`. */
export function findListingRoot(
  dir: string,
  packageManagerOf: (root: string) => PackageManager,
  read = readOptionalFile
): ListingRoot {
  const unreadable: UnreadableFileError[] = []
  let isInside = false
  const root = findUp(dirname(dir), (folder) => {
    try {
      const manifest = read<{ workspaces?: { packages?: unknown } }>(
        join(folder, 'package.json'),
        'JSON',
        JSON.parse
      )
      const workspaces = manifest?.workspaces
      if (!workspaces) return undefined
      isInside = true
      const globs = workspaces.packages ?? workspaces
      return lists(globs, folder, dir, packageManagerOf(folder), read) ? folder : undefined
    } catch (error) {
      unreadable.push(error as UnreadableFileError)
      return undefined
    }
  })
  return { root, isInside, unreadable }
}

/**
 * The root of the workspace that the project in `dir` is installed with, whichever package manager
 * that is: pnpm goes by pnpm-workspace.yaml, the others by `workspaces`. Of two, the nearer one.
 */
export function findWorkspaceRoot(
  dir: string,
  packageManagerOf: (root: string) => PackageManager,
  read = readOptionalFile
): string | undefined {
  const roots: string[] = []
  const pnpm = findPnpmWorkspace(dir, read)
  // Of a file it can't read, only pnpm itself can say what is wrong. It does so at the root.
  const isInside = pnpm && (pnpm.lists || pnpm.root === dir || pnpm.unreadable)
  if (isInside && packageManagerOf(pnpm.root) === 'pnpm') roots.push(pnpm.root)
  const { root } = findListingRoot(dir, packageManagerOf, read)
  if (root && packageManagerOf(root) !== 'pnpm') roots.push(root)
  if (roots.length > 0) return roots.sort((a, b) => b.length - a.length)[0]

  // A member may be a link, and a project may be reached through one.
  const real = realFolder(dir)
  return real === dir ? undefined : findWorkspaceRoot(real, packageManagerOf, read)
}

/** Whether the project in `dir` lies in the folder of a workspace, and none lists it. */
export function isUnlisted(
  dir: string,
  packageManagerOf: (root: string) => PackageManager,
  read = readOptionalFile
): boolean {
  const pnpm = findPnpmWorkspace(dir, read, dirname(dir))
  if (pnpm?.lists && packageManagerOf(pnpm.root) === 'pnpm') return false
  const { root, isInside } = findListingRoot(dir, packageManagerOf, read)
  if (root && packageManagerOf(root) !== 'pnpm') return false
  return pnpm !== null || isInside
}

/**
 * Whether the globs of the workspace in `root` include `member`. An exclusion wins wherever it stands,
 * but npm and Bun know a way to take it back, and Yarn 1 doesn't know exclusions at all.
 */
function lists(
  globs: unknown,
  root: string,
  member: string,
  packageManager: PackageManager,
  read = readOptionalFile
): boolean {
  if (!Array.isArray(globs)) return false
  const yarn = packageManager === 'yarn' ? yarnVersion(root, read) : undefined
  const isNewYarn = yarn !== undefined && yarn > 1
  const folder = relative(root, member).split(sep).join('/')
  // Compared as manifests, because `packages/**` includes `packages` itself.
  const matches = (glob: string) =>
    matchesGlob(posix.join(folder, 'package.json'), posix.join(glob, 'package.json'))

  const included: string[] = []
  const excluded: string[] = []
  for (const written of globs.filter((glob) => typeof glob === 'string')) {
    const isExclusion = written.startsWith('!')
    let glob = isExclusion ? written.slice(1) : written
    // Only npm takes `/packages/*` for a folder of the workspace.
    if (packageManager === 'npm') glob = glob.replace(/^\.?\/+/, '')
    if (isExclusion) {
      if (yarn !== 1) excluded.push(glob)
      // Yarn 2 and newer leave out what is in an excluded folder, too.
      if (isNewYarn) excluded.push(posix.join(glob, '**'))
      continue
    }
    // Bun never excludes a folder that is listed by its name.
    if (packageManager === 'bun' && !/[*?[{]/.test(glob) && matches(glob)) return true
    // In npm, a glob inside an exclusion that stands before it takes that back. This is npm's own
    // loop: after an exclusion that it takes back, it passes over the next one.
    for (let i = 0; packageManager === 'npm' && i < excluded.length; i++) {
      if (matchesGlob(glob, excluded[i])) excluded.splice(i, 1)
    }
    // To Yarn 2 and newer, `packages/**` is only what lies in `packages`.
    included.push(isNewYarn ? glob.replace(/\/\*\*\/?$/, '/**/*') : glob)
  }
  return included.some(matches) && !excluded.some(matches)
}

/** `path.matchesGlob` without the ExperimentalWarning that Node.js 23 and 24.0 print for it. */
function matchesGlob(path: string, glob: string): boolean {
  const { emitWarning } = process
  process.emitWarning = () => {}
  try {
    return posix.matchesGlob(path, glob)
  } finally {
    process.emitWarning = emitWarning
  }
}

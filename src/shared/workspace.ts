import { existsSync } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { findUp } from './fs/find-up'
import { needTable, readOptionalFile, type UnreadableFileError } from './fs/io'
import { PNPM_WORKSPACE_FILE, parseYaml } from './pnpm-catalogs'
import type { PackageManager } from './types'

/*
 * Whose workspace a project belongs to. This decides whose `.npmrc` counts, so it is as strict as the
 * package managers: a project that only lies in the folder of a workspace is none of its members, and
 * a member stays one when it is a repository of its own. Unlike `findWorkspaceRoot`, it needs no
 * lockfile.
 */

export interface PnpmWorkspace {
  root: string
  /** Its pnpm-workspace.yaml. */
  file: string
  /** What is in there. */
  settings: Record<string, unknown>
  /** Whether the workspace lists the project as one of its members. */
  lists: boolean
  /** Why nobody can tell. */
  unreadable?: UnreadableFileError
}

/** The workspace at or above the project in `dir` that pnpm sees: the nearest pnpm-workspace.yaml. */
export function findPnpmWorkspace(dir: string): PnpmWorkspace | null {
  const found = findUp<PnpmWorkspace>(dir, (root) => {
    const file = join(root, PNPM_WORKSPACE_FILE)
    if (!existsSync(file)) return undefined
    try {
      const data = readOptionalFile(file, 'YAML', (text) => parseYaml(text, { merge: true }))
      const settings = needTable(data, file, 'it')
      return { root, file, settings, lists: lists(settings.packages, root, dir, 'pnpm') }
    } catch (error) {
      return { root, file, settings: {}, lists: false, unreadable: error as UnreadableFileError }
    }
  })
  return found ?? null
}

export interface ListingRoot {
  /** The nearest folder above whose package.json lists the project in `workspaces`. */
  root?: string
  /** The package.json files before it that can't be read. One of them may list the project, too. */
  unreadable: UnreadableFileError[]
}

/** The workspace of the project in `dir` for the package managers that read `workspaces`. */
export function findListingRoot(
  dir: string,
  packageManagerOf: (root: string) => PackageManager
): ListingRoot {
  const unreadable: UnreadableFileError[] = []
  const root = findUp(dirname(dir), (folder) => {
    try {
      const manifest = readOptionalFile<{ workspaces?: { packages?: unknown } }>(
        join(folder, 'package.json'),
        'JSON',
        JSON.parse
      )
      const workspaces = manifest?.workspaces
      if (!workspaces) return undefined
      const globs = workspaces.packages ?? workspaces
      return lists(globs, folder, dir, packageManagerOf(folder)) ? folder : undefined
    } catch (error) {
      unreadable.push(error as UnreadableFileError)
      return undefined
    }
  })
  return { root, unreadable }
}

/**
 * Whether the globs of the workspace in `root` include `member`. All package managers let an
 * exclusion win wherever it stands, but npm and Bun know a way to take it back.
 */
function lists(
  globs: unknown,
  root: string,
  member: string,
  packageManager: PackageManager
): boolean {
  if (!Array.isArray(globs)) return false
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
      excluded.push(glob)
      continue
    }
    // Bun never excludes a folder that is listed by its name.
    if (packageManager === 'bun' && !/[*?[{]/.test(glob) && matches(glob)) return true
    // In npm, a glob inside an exclusion that stands before it takes that back. This is npm's own
    // loop: after an exclusion that it takes back, it passes over the next one.
    for (let i = 0; packageManager === 'npm' && i < excluded.length; i++) {
      if (matchesGlob(glob, excluded[i])) excluded.splice(i, 1)
    }
    included.push(glob)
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

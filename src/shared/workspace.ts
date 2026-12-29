import type { Dirent } from 'node:fs'
import { dirname, join, posix, relative, sep } from 'node:path'
import { findUp } from './fs/find-up'
import { type FolderReader, isManifestName, readFolder } from './fs/folders'
import { needTable, readOptionalFile, type UnreadableFileError } from './fs/io'
import type { Link } from './fs/links'
import { isWithin, realFolder } from './fs/paths'
import { compareManifestPaths } from './manifest-order'
import { yarnVersion } from './package-manager-version'
import { PNPM_WORKSPACE_FILE, parseYaml } from './pnpm-catalogs'
import type { PackageManager } from './types'

const FOLDERS_AT_ONCE = 8

/*
 * Whose workspace a project belongs to. This decides whose `.npmrc` counts and where the install runs,
 * so it is as strict as the package managers: a project that only lies in the folder of a workspace is
 * none of its members, and a member stays one when it is a repository of its own. Lockfiles don't
 * matter.
 *
 * Whoever asks about many projects passes a `read` that remembers what it has read.
 */

/** One of the paths that lead to a project. */
export interface ProjectPath {
  path: string
  /** The link that it goes through. Not every package manager follows each link. */
  link?: string
}

/** What a workspace says are its members, as it is written, or why nobody can tell. */
interface MemberList {
  globs?: unknown
  /** All that a pnpm-workspace.yaml says. */
  settings?: Record<string, unknown>
  unreadable?: UnreadableFileError
}

/*
 * What a pnpm-workspace.yaml says, by its text. Which package manager, which registry, which members:
 * each of those questions walks up to the file, and parsing it is what costs. A file that was
 * written since has another text.
 */
const parsedWorkspaces = new Map<string, unknown>()

function parseWorkspace(text: string): unknown {
  let data = parsedWorkspaces.get(text)
  if (data === undefined) {
    // An empty file is one, too.
    data = parseYaml(text, { merge: true }) ?? {}
    parsedWorkspaces.set(text, data)
  }
  return data
}

/** The list of the pnpm-workspace.yaml in `root`. Undefined when there is none. */
function pnpmList(root: string, read: typeof readOptionalFile): MemberList | undefined {
  try {
    const file = join(root, PNPM_WORKSPACE_FILE)
    const data = read(file, 'YAML', parseWorkspace)
    if (data === null) return undefined
    const settings = needTable(data, file, 'it')
    return { globs: settings.packages, settings }
  } catch (error) {
    return { unreadable: error as UnreadableFileError }
  }
}

/** `workspaces` of the package.json in `root`. Undefined when it has none. */
function manifestList(root: string, read: typeof readOptionalFile): MemberList | undefined {
  try {
    const file = join(root, 'package.json')
    const manifest = read<{ workspaces?: { packages?: unknown } }>(file, 'JSON', JSON.parse)
    const workspaces = manifest?.workspaces
    return workspaces ? { globs: workspaces.packages ?? workspaces } : undefined
  } catch (error) {
    return { unreadable: error as UnreadableFileError }
  }
}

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

/**
 * The workspace at or above the project in `dir` that pnpm sees: the nearest pnpm-workspace.yaml.
 */
export function findPnpmWorkspace(dir: string, read = readOptionalFile): PnpmWorkspace | null {
  const found = findUp<PnpmWorkspace>(dir, (root) => {
    const list = pnpmList(root, read)
    if (!list) return undefined
    const { globs, settings = {}, unreadable } = list
    const file = join(root, PNPM_WORKSPACE_FILE)
    const isListed = lists(globs, root, { path: dir }, 'pnpm', read) !== false
    return { root, file, settings, lists: isListed, unreadable }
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
  packageManagerOf: (root: string) => PackageManager,
  read = readOptionalFile
): ListingRoot {
  const unreadable: UnreadableFileError[] = []
  const root = findUp(dirname(dir), (folder) => {
    const list = manifestList(folder, read)
    if (list?.unreadable) unreadable.push(list.unreadable)
    if (!list?.globs) return undefined
    const isListed = lists(list.globs, folder, { path: dir }, packageManagerOf(folder), read)
    return isListed ? folder : undefined
  })
  return { root, unreadable }
}

export interface FoundWorkspace {
  root: string
  /** Yarn 1 has it in the workspace, but started in its folder installs it by itself. */
  excludes: boolean
}

/**
 * All workspaces that have the project at `member` in them, the nearest first. Each goes by the file
 * that its package manager reads: pnpm by pnpm-workspace.yaml, the others by `workspaces`.
 */
export function findWorkspaces(
  member: ProjectPath,
  packageManagerOf: (root: string) => PackageManager,
  read = readOptionalFile
): FoundWorkspace[] {
  const found: FoundWorkspace[] = []
  let isNearest = true
  findUp(member.path, (root) => {
    const yaml = pnpmList(root, read)
    if (yaml && packageManagerOf(root) === 'pnpm') {
      // Of a file it can't read, only pnpm itself can say what is wrong. It does so at the root.
      const isBroken = isNearest && yaml.unreadable !== undefined
      isNearest = false
      if (isBroken || root === member.path || lists(yaml.globs, root, member, 'pnpm', read)) {
        found.push({ root, excludes: false })
      }
      return undefined
    }
    const list = root === member.path ? undefined : manifestList(root, read)
    const packageManager = list && packageManagerOf(root)
    if (packageManager && packageManager !== 'pnpm') {
      const listed = lists(list.globs, root, member, packageManager, read)
      if (listed) found.push({ root, excludes: listed === 'excluded' })
    }
    return undefined
  })
  return found
}

/** The workspaces in whose folder `dir` lies, listed or not, with the globs of all their lists. */
export function findWorkspacesAround(
  dir: string,
  read = readOptionalFile
): { root: string; globs: string[] }[] {
  const around: { root: string; globs: string[] }[] = []
  findUp(dirname(dir), (root) => {
    const inManifest = manifestList(root, read)
    const found = [pnpmList(root, read), inManifest?.unreadable ? undefined : inManifest]
    const listed = found.filter((list) => list !== undefined)
    if (listed.length > 0)
      around.push({ root, globs: listed.flatMap(({ globs }) => strings(globs)) })
    return undefined
  })
  return around
}

const strings = (globs: unknown): string[] =>
  Array.isArray(globs) ? globs.filter((glob) => typeof glob === 'string') : []

/**
 * The folders of the members that the workspace in `root` lists, sorted. Among them can be some
 * without a package.json, where nothing further down is looked for. pnpm and Yarn 2 and newer
 * count the root as one. The list alone decides: what a scan leaves out is a member all the same.
 * `onLinks` gets the links in all folders that were read for it, but for those behind another link.
 * Whoever walks the same tree too passes the same `sharedFolderReader`.
 */
export async function findMembers(
  root: string,
  packageManager: PackageManager,
  read = readOptionalFile,
  onLinks?: (links: Link[]) => void,
  listFolder: FolderReader = readFolder
): Promise<string[]> {
  const list = packageManager === 'pnpm' ? pnpmList(root, read) : manifestList(root, read)
  const globs = strings(list?.globs)
  if (globs.length === 0) return []
  // The scan of the project walks here, too.
  listFolder.keep?.()
  // Yarn 1 asks the registry for a dependency with the name of its root. A Yarn of no known version
  // counts as a newer one, so the name stays.
  const countsRoot =
    packageManager === 'pnpm' || (packageManager === 'yarn' && yarnVersion(root, read) !== 1)
  const found = new Set(countsRoot ? [root] : [])
  const named = globs.join()
  const links: Link[] = []
  const followed = new Set<string>()
  // Every path below the root starts with it.
  const rootPrefix = join(root, '_').slice(0, -1)
  const addIfListed = ({ path, link }: ProjectPath) => {
    if (lists(globs, root, { path, link }, packageManager, read)) found.add(path)
  }
  /** Looks through what is in `folder`, and returns the folders that can have more members. */
  const look = (folder: ProjectPath, entries: Dirent[] | null): ProjectPath[] => {
    const below: ProjectPath[] = []
    // Without a package.json it is no member. Where nobody can tell, the list alone decides.
    if (folder.path !== root && (!entries || entries.some(({ name }) => isManifestName(name)))) {
      addIfListed(folder)
    }
    for (const entry of entries ?? []) {
      const { name } = entry
      if (name === 'node_modules' || (name[0] === '.' && !named.includes(name))) continue
      const path = join(folder.path, name)
      let through = folder.link
      if (entry.isSymbolicLink()) {
        const target = realFolder(path)
        if (!folder.link) links.push({ path, target })
        if (followed.has(target) || isWithin(target, folder.path)) continue
        followed.add(target)
        through = path
      } else if (!entry.isDirectory()) {
        continue
      }
      const member = { path, link: through }
      const inRoot = path.slice(rootPrefix.length).split(sep).join('/')
      if (canHoldMembers(inRoot, globs)) below.push(member)
      else addIfListed(member)
    }
    return below
  }
  // A few at a time. `**` leads to every folder of a repository, build output included: with all of
  // them at once, the picker doesn't react to a key until the last one is read.
  const folders: ProjectPath[] = [{ path: root }]
  for (let next = 0; next < folders.length; ) {
    const batch = folders.slice(next, next + FOLDERS_AT_ONCE)
    next += batch.length
    const listed = await Promise.all(batch.map(({ path }) => listFolder(path)))
    // In the order they were asked for, so that the disk's timing decides nothing.
    batch.forEach((folder, index) => {
      for (const more of look(folder, listed[index])) folders.push(more)
    })
  }
  onLinks?.(links)
  return [...found].sort(compareManifestPaths)
}

/**
 * Whether the globs of the workspace in `root` include `member`. An exclusion wins wherever it stands,
 * but npm and Bun know a way to take it back, and Yarn 1 has the excluded in its workspace all the same.
 */
function lists(
  globs: unknown,
  root: string,
  { path, link }: ProjectPath,
  packageManager: PackageManager,
  read: typeof readOptionalFile
): boolean | 'excluded' {
  const yarn = packageManager === 'yarn' ? yarnVersion(root, read) : undefined
  const isNewYarn = yarn !== undefined && yarn > 1
  const folder = relative(root, path).split(sep).join('/')
  // Compared as manifests, because `packages/**` includes `packages` itself.
  const matches = (glob: string) =>
    matchesGlob(posix.join(folder, 'package.json'), posix.join(glob, 'package.json')) &&
    followsLink(glob)
  // Any glob can name a link, but only pnpm and Yarn 2 and newer look for members behind the links
  // that `**` comes upon. To npm and Yarn 1 such a link can be a member itself, to Bun not even that.
  const followsLink = (glob: string) => {
    if (!link || !isWithin(root, link) || packageManager === 'pnpm' || isNewYarn) return true
    const deep = posix.normalize(glob).split('/').indexOf('**')
    const isNamed = deep === -1 || deep >= relative(root, link).split(sep).length
    return isNamed || (packageManager !== 'bun' && link === path)
  }

  const included: string[] = []
  const excluded: string[] = []
  for (const written of strings(globs)) {
    const isExclusion = written.startsWith('!')
    let glob = isExclusion ? written.slice(1) : written
    // Only npm takes `/packages/*` for a folder of the workspace.
    if (packageManager === 'npm') glob = glob.replace(/^\.?\/+/, '')
    if (isExclusion) {
      excluded.push(glob)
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
  if (!included.some(matches)) return false
  return !excluded.some(matches) || (yarn === 1 && 'excluded')
}

/**
 * Whether a member that the globs name can lie below `folder`, a path from the root of the workspace.
 * Exclusions don't count: not everyone knows them.
 */
export function canHoldMembers(folder: string, globs: string[]): boolean {
  const names = folder.split('/')
  return globs.some((glob) => {
    if (glob.startsWith('!')) return false
    if (/\{[^}]*\//.test(glob)) return true // Such as `{packages,libs/ui}/*`: no telling how deep.
    const parts = posix.normalize(glob.replace(/^\/+/, '')).split('/')
    const depth = Math.min(names.length, parts.concat('**').indexOf('**'))
    const start = (path: string[]) => path.slice(0, depth).join('/')
    return parts.length > depth && (depth === 0 || matchesGlob(start(names), start(parts)))
  })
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

import {
  type Dirent,
  existsSync,
  promises as fsPromises,
  readdirSync,
  type Stats,
  statSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { compareManifestPaths } from '../manifest-order'
import { type FolderReader, readFolder } from './folders'
import { isPassedOver, type Link } from './links'
import { isWithin } from './paths'

/**
 * Normalize a relative path to forward slashes before matching the config file exclude patterns.
 * On Windows `path.relative` yields backslash separators (e.g. `packages\skipme`), but users write
 * exclude regexes with `/` (e.g. `^packages/skipme(?:/|$)`). Without this, excludes silently fail
 * on Windows and a path the user meant to skip gets scanned and upgraded.
 */
function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/')
}

/** The config file's `exclude`, with the directory its patterns are written for. */
export interface ConfigExclude {
  dir: string
  patterns: string[]
}

export interface PackageJsonScanOptions {
  concurrency?: number
  /** Directory names that should be scanned even though they appear in the default skip list. */
  scanDirs?: string[]
  /** `exclude` patterns from the config file, which describe paths from that file's directory. */
  configExclude?: ConfigExclude
  /**
   * Called with the repo-relative path of a directory that holds a package.json but was pruned
   * by the default skip list (not by the dot-prefix rule or user exclude patterns). Lets callers
   * warn that a package was silently skipped and can be re-included via `scanDirs`.
   */
  onSkippedPackageDir?: (relativePath: string) => void
  /**
   * Called with the repo-relative path of a link to a package.json, or to a directory with one, that
   * is not followed because it leads out of `rootDir`: that project is somebody else's.
   */
  onLinkOutside?: (relativePath: string) => void
  /**
   * Called with each folder that can't be listed, and the error code: whatever it holds is not
   * found. Not with one that is gone, or that turns out to be a file.
   */
  onUnreadableDir?: (path: string, reason: string) => void
  /**
   * Called with every link in the folders that are read, wherever it leads and whether or not it is
   * excluded. Not with one named node_modules or .git.
   */
  onLink?: (link: Link) => void
  /** Called with each package.json path the moment it is found, before the scan has finished. */
  onPackageJson?: (packageJsonPath: string) => void
  /** Lists a folder. Who walks the same tree too passes the same `sharedFolderReader`. */
  readFolder?: FolderReader
}

/** A folder that is still to be listed. */
interface Folder {
  /** The way to it from the root that the scan was given. */
  path: string
  /**
   * The same string where that is the same: there can be a hundred thousand of them. None where
   * only the disk can tell.
   */
  realPath?: string
  depth: number
}

type PendingLink = Pick<Folder, 'path' | 'depth'> & { isDirectory: boolean }

/**
 * A name with such a character can come out of `readdir` in another form than out of `realpath`:
 * exFAT and FAT32 take an accented letter apart in the one and not in the other.
 */
const BEYOND_ASCII = /[\u0080-\uffff]/

/** What the names in `folder` follow, as `join` puts them together, but once for all of them. */
const prefixOf = (folder: string) => join(folder, '_').slice(0, -1)

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  'out',
  'lib',
  'es',
  'esm',
  'cjs',
])

/**
 * `__fixtures__`, `__mocks__`, `__tests__`, `__snapshots__`, `__generated__`: the dunder prefix is a
 * tooling convention for directories that hold test data and generated code, the same way a dot
 * prefix marks a tool's own directory. Manifests under them name packages that are not on the
 * registry, so scanning them costs a wasted request and offers an upgrade nobody wants.
 */
const TOOLING_DIR_PREFIX = '__'

/**
 * Skip dirs that are ambiguous source-vs-build directories where a real package may legitimately
 * live. Only these trigger the "silently skipped a package" warning — node_modules and build-output
 * dirs (dist/build/coverage/out) routinely contain package.json files and would be pure noise.
 */
const WARN_SKIP_DIRS = new Set(['lib', 'es', 'esm', 'cjs'])

/** Names the caller opted back into via `scanDirs`, which outrank every default skip rule. */
function buildScanSet(scanDirs?: string[]): Set<string> {
  return new Set(scanDirs ?? [])
}

type SkipReason = null | 'hidden' | 'skip-dir'

function classifyDirectory(name: string, scanSet: Set<string>): SkipReason {
  if (scanSet.has(name)) return null
  if (name.startsWith('.')) return 'hidden'
  if (SKIP_DIRS.has(name) || name.startsWith(TOOLING_DIR_PREFIX)) return 'skip-dir'
  return null
}

/**
 * Cheaply decide whether a pruned directory looks like it holds a real package — a package.json
 * directly inside it, or inside any immediate child (the common `lib/<pkg>/package.json` monorepo
 * layout). Stays shallow (depth 1) so detecting a skip doesn't re-walk the subtree we just pruned.
 */
function prunedDirHoldsPackage(dir: string): boolean {
  if (existsSync(join(dir, 'package.json'))) {
    return true
  }
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return false
  }
  for (const entry of entries) {
    if (entry.startsWith('.')) continue
    const child = join(dir, entry)
    try {
      if (statSync(child).isDirectory() && existsSync(join(child, 'package.json'))) {
        return true
      }
    } catch {
      // Skip children we can't stat
    }
  }
  return false
}

/**
 * Decide whether to descend into a directory, and notify when one is pruned by the default skip
 * list despite containing a package.json (so the caller can surface a "silently skipped" warning).
 */
function shouldTraverse(
  name: string,
  fullPath: string,
  relativePath: string,
  scanSet: Set<string>,
  onSkippedPackageDir?: (relativePath: string) => void
): boolean {
  const reason = classifyDirectory(name, scanSet)
  if (reason === null) {
    return true
  }
  if (
    reason === 'skip-dir' &&
    WARN_SKIP_DIRS.has(name) &&
    onSkippedPackageDir &&
    prunedDirHoldsPackage(fullPath)
  ) {
    onSkippedPackageDir(relativePath)
  }
  return false
}

/**
 * Whether a path (relative to `rootDir`, forward slashes) is excluded. `--exclude` patterns are
 * matched against that path; config patterns against the path from the config file, so
 * `^packages/legacy` means the same directory whether inup runs in the repo root or in
 * `packages/`. A config pattern that excludes `rootDir` itself, or the package.json in it, is
 * matched from `rootDir` instead: running inup inside an excluded directory is asking for it to be
 * scanned.
 */
function buildExcludeTest(
  rootDir: string,
  patterns: string[],
  configExclude: ConfigExclude | undefined
): (path: string) => boolean {
  const compile = (list: string[]) => list.map((pattern) => new RegExp(pattern, 'i'))
  const fromConfig = compile(configExclude?.patterns ?? [])
  const rootPath = configExclude ? toPosixPath(relative(configExclude.dir, rootDir)) : ''
  if (rootPath === '') {
    const all = [...compile(patterns), ...fromConfig]
    return (path) => all.some((regex) => regex.test(path))
  }
  // `^packages/legacy/.+` leaves nothing of the directory, but doesn't match its own path.
  const coversRoot = (regex: RegExp) =>
    regex.test(rootPath) || regex.test(`${rootPath}/package.json`)
  const fromRoot = [...compile(patterns), ...fromConfig.filter(coversRoot)]
  const fromConfigDir = fromConfig.filter((regex) => !coversRoot(regex))
  return (path) =>
    fromRoot.some((regex) => regex.test(path)) ||
    fromConfigDir.some((regex) => regex.test(`${rootPath}/${path}`))
}

export async function findAllPackageJsonFilesAsync(
  rootDir: string = process.cwd(),
  excludePatterns: string[] = [],
  maxDepth: number = 10,
  onProgress?: (current: string, found: number) => void,
  options: PackageJsonScanOptions = {}
): Promise<string[]> {
  const packageJsonFiles: string[] = []
  /** Real paths, so that nothing counts twice however many links lead to it. */
  const visitedPaths = new Set<string>()
  const foundPaths = new Set<string>()
  let directoriesScanned = 0
  let lastProgressAt = 0
  const progressIntervalMs = 250
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 16, 64))
  const scanSet = buildScanSet(options.scanDirs)

  const isExcluded = buildExcludeTest(rootDir, excludePatterns, options.configExclude)
  const listFolder = options.readFolder ?? readFolder
  const realPathOf = (path: string) => fsPromises.realpath(path).catch(() => null)
  const realRoot = await realPathOf(rootDir)
  if (realRoot === null) return []

  // Every path the scan makes starts with it.
  const rootPrefix = prefixOf(rootDir)
  const inRoot = (path: string) => path.slice(rootPrefix.length)

  function reportProgress(dir: string, force: boolean = false): void {
    if (!onProgress) return

    const now = Date.now()
    if (!force && now - lastProgressAt < progressIntervalMs) {
      return
    }

    lastProgressAt = now
    onProgress((dir === rootDir ? '' : inRoot(dir)) || '.', packageJsonFiles.length)
  }

  // Not taken off the front: `shift` moves all that is left, which takes seconds for 40,000 folders.
  const folders: Folder[] = []
  let nextFolder = 0
  const links: PendingLink[] = []
  let areLinksSorted = true
  let activeTasks = 0
  let failedError: unknown = null
  let resolveDone: (() => void) | null = null
  let rejectDone: ((error: unknown) => void) | null = null

  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  function finishIfIdle(): void {
    // No link waits here: with nothing else to do, pump() has just begun with the next one.
    if (nextFolder === folders.length && activeTasks === 0) {
      resolveDone?.()
    }
  }

  function schedule(folder: Folder): void {
    folders.push(folder)
    pump()
  }

  function addPackageJson(path: string, realPath: string): void {
    if (foundPaths.has(realPath)) return
    foundPaths.add(realPath)
    packageJsonFiles.push(path)
    options.onPackageJson?.(path)
  }

  async function followLink({ path, depth, isDirectory }: PendingLink): Promise<void> {
    const realPath = await realPathOf(path)
    if (!isWithin(realRoot as string, realPath ?? path)) {
      if (!isDirectory || prunedDirHoldsPackage(path)) {
        options.onLinkOutside?.(toPosixPath(inRoot(path)))
      }
    } else if (!isDirectory) {
      addPackageJson(path, realPath ?? path)
    } else if (realPath !== null) {
      schedule({ path, realPath, depth })
    }
  }

  /** Asks again what keeps a folder from being listed: only a folder that failed gets here. */
  async function reportUnreadable(dir: string): Promise<void> {
    const code = await fsPromises.readdir(dir).then(
      () => undefined,
      (error: NodeJS.ErrnoException) => error.code
    )
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      options.onUnreadableDir?.(dir, code ?? 'the listing failed')
    }
  }

  async function processDirectory({ path: dir, realPath: known, depth }: Folder): Promise<void> {
    if (depth > maxDepth) {
      return
    }
    const realPath = await (known ?? realPathOf(dir))
    if (realPath === null) {
      await reportUnreadable(dir)
      return
    }
    if (visitedPaths.has(realPath)) {
      return
    }
    visitedPaths.add(realPath)

    const entries = await listFolder(dir)
    // A folder that can't be listed still counts. One that has no real path doesn't.
    if (!entries) {
      await reportUnreadable(dir)
      if ((await realPathOf(dir)) === null) return
    }

    directoriesScanned++
    if (directoriesScanned % 10 === 0 || directoriesScanned === 1) {
      reportProgress(dir, true)
    }
    if (!entries) {
      return
    }
    reportProgress(dir)

    const prefix = prefixOf(dir)
    // Of an entry that is no link, the real path follows from that of its folder. It is asked for
    // only where the name can be written in two ways, so that a link to it gets the same one.
    const realPrefix = prefixOf(realPath)
    const isOwnPath = realPrefix === prefix

    for (const entry of entries) {
      const file = entry.name
      const isLink = entry.isSymbolicLink()
      // Of all files only package.json matters.
      if (!isLink && !entry.isDirectory() && file !== 'package.json') {
        continue
      }
      const fullPath = prefix + file
      const relativePath = inRoot(fullPath)

      if (options.onLink && isLink && !isPassedOver(file)) {
        const path = realPrefix + file
        options.onLink({ path, target: (await realPathOf(path)) ?? path })
      }

      if (isExcluded(toPosixPath(relativePath))) {
        continue
      }

      let target: Dirent | Stats
      try {
        target = isLink ? await fsPromises.stat(fullPath) : entry
      } catch {
        continue
      }

      const isDirectory = target.isDirectory()
      if (isDirectory) {
        if (!shouldTraverse(file, fullPath, relativePath, scanSet, options.onSkippedPackageDir)) {
          continue
        }
      } else if (file !== 'package.json' || !target.isFile()) {
        continue
      }

      if (isLink) {
        links.push({ path: fullPath, depth: depth + 1, isDirectory })
        areLinksSorted = false
        continue
      }
      const real = isOwnPath ? fullPath : realPrefix + file
      if (!isDirectory) {
        addPackageJson(fullPath, real)
      } else {
        const realPath = BEYOND_ASCII.test(file) ? undefined : real
        schedule({ path: fullPath, realPath, depth: depth + 1 })
      }
    }
  }

  /**
   * Links wait until everything else is found, and go one at a time: a package counts under its own
   * path when that is scanned, too, and which one it gets never depends on the disk's timing.
   */
  function nextTask(): Promise<void> | undefined {
    if (nextFolder < folders.length) {
      return processDirectory(folders[nextFolder++])
    }
    if (activeTasks > 0) return undefined
    // Only when there are new ones: a tree can have thousands.
    if (!areLinksSorted) {
      links.sort((a, b) => a.path.localeCompare(b.path, 'en'))
      areLinksSorted = true
    }
    const link = links.shift()
    return link && followLink(link)
  }

  function pump(): void {
    while (activeTasks < concurrency && !failedError) {
      const task = nextTask()
      if (!task) break

      activeTasks++
      void task
        .catch((error) => {
          // First error wins; a second in-flight task rejecting in the same
          // tick is a race window that cannot be scheduled deterministically.
          /* v8 ignore start */
          if (!failedError) {
            failedError = error
            rejectDone?.(error)
          }
          /* v8 ignore stop */
        })
        .finally(() => {
          activeTasks--
          if (failedError) {
            return
          }
          pump()
          finishIfIdle()
        })
    }
  }

  schedule({ path: rootDir, realPath: realRoot, depth: 0 })
  await done

  // Found in the order the disk answered.
  return packageJsonFiles.sort(compareManifestPaths)
}

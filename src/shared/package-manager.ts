import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import chalk from 'chalk'
import { findUp } from './fs/find-up'
import { readOptionalFile } from './fs/io'
import { realFolder } from './fs/paths'
import { usedVersion } from './package-manager-version'
import { PNPM_WORKSPACE_FILE } from './pnpm-catalogs'
import type { PackageJson, PackageManager, PackageManagerInfo, UpgradeOptions } from './types'
import { findWorkspaces } from './workspace'

/**
 * Lock files in detection priority order — the single table `detect()`, each manager's `lockFile`
 * and `lockFilesOf` read from. A manager's first entry is its current format.
 */
const LOCK_FILES: ReadonlyArray<{ file: string; pm: PackageManager }> = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  // Bun >= 1.2 writes a text `bun.lock`; older versions wrote the binary `bun.lockb`.
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'npm-shrinkwrap.json', pm: 'npm' },
]

function primaryLockFile(pm: PackageManager): string {
  // Every manager has an entry above, so find() never misses.
  return (LOCK_FILES.find((entry) => entry.pm === pm) as { file: string }).file
}

/** Every name a lockfile of `pm` can have. */
export function lockFilesOf(pm: PackageManager): string[] {
  return LOCK_FILES.filter((entry) => entry.pm === pm).map(({ file }) => file)
}

/** Whether any package manager has a lockfile in `dir`. */
export function hasLockFile(dir: string): boolean {
  return LOCK_FILES.some(({ file }) => existsSync(join(dir, file)))
}

const PACKAGE_MANAGERS: Record<PackageManager, PackageManagerInfo> = {
  npm: {
    name: 'npm',
    displayName: 'npm',
    lockFile: primaryLockFile('npm'),
    workspaceFile: null, // Uses package.json workspaces field
    installCommand: 'npm install',
    color: chalk.red,
  },
  yarn: {
    name: 'yarn',
    displayName: 'yarn',
    lockFile: primaryLockFile('yarn'),
    workspaceFile: null, // Uses package.json workspaces field
    installCommand: 'yarn install',
    // Yarn Berry defaults to immutable installs in CI; --no-immutable lets the lockfile update.
    writeInstallCommand: 'yarn install --no-immutable',
    color: chalk.blue,
  },
  pnpm: {
    name: 'pnpm',
    displayName: 'pnpm',
    lockFile: primaryLockFile('pnpm'),
    workspaceFile: 'pnpm-workspace.yaml',
    installCommand: 'pnpm install',
    // pnpm defaults to --frozen-lockfile in CI; --no-frozen-lockfile lets the lockfile update.
    writeInstallCommand: 'pnpm install --no-frozen-lockfile',
    color: chalk.yellow,
  },
  bun: {
    name: 'bun',
    displayName: 'bun',
    lockFile: primaryLockFile('bun'),
    workspaceFile: null, // Uses package.json workspaces field
    installCommand: 'bun install',
    color: chalk.magenta,
  },
}

/** Every supported package manager name (the valid values of --package-manager). */
export const PACKAGE_MANAGER_NAMES = Object.keys(PACKAGE_MANAGERS) as PackageManager[]

/** What the files in each folder say about the package manager, as far as somebody looked. */
export type FolderHints = Map<string, PackageManagerInfo | null | undefined>

// biome-ignore lint/complexity/noStaticOnlyClass: intentional namespace-style API used throughout the codebase
export class PackageManagerDetector {
  /**
   * The package manager of the project in `cwd`: that of the workspace that lists it, whatever
   * lockfile was left in its own folder, else the nearest one named from `cwd` upward.
   */
  static detect(cwd: string = process.cwd(), { quiet = false } = {}): PackageManagerInfo {
    const start = resolve(cwd)
    // It may be started in a link.
    const [workspace] = [start, realFolder(start)].flatMap((path) =>
      findWorkspaces({ path }, (dir) => PackageManagerDetector.detectQuietly(dir) ?? 'npm')
    )
    const detected = PackageManagerDetector.find(workspace?.root ?? start, { quiet })
    if (detected) {
      return detected
    }

    // Fallback to npm. Warn on stderr so it never corrupts --json output on stdout.
    if (!quiet) {
      console.error(
        chalk.yellow(
          '⚠️  No package manager detected. Defaulting to npm. Consider adding a "packageManager" field to your package.json.'
        )
      )
    }
    return PACKAGE_MANAGERS.npm
  }

  /**
   * The package manager that `dir`, or the nearest parent with a hint, names: without warnings,
   * without a fallback, and without asking whether a workspace lists the project. Whoever asks about
   * many projects passes a `known` that keeps what each folder says.
   */
  static detectQuietly(dir: string, known?: FolderHints): PackageManager | undefined {
    return PackageManagerDetector.find(dir, { quiet: true, known })?.name
  }

  /** `usedVersion` of package-manager-version.ts, for one project. */
  static usedVersion(dir: string, name: PackageManager): string | undefined {
    return usedVersion(dir, name)
  }

  private static find(
    cwd: string,
    { quiet, known = new Map() }: { quiet: boolean; known?: FolderHints }
  ): PackageManagerInfo | null {
    const start = resolve(cwd)
    const home = homedir()
    const detected = findUp<PackageManagerInfo | null>(start, (dir) => {
      // A lockfile in the home directory is a stray from an install run there, not this project's.
      if (dir === home && dir !== start) return null
      if (!known.has(dir)) known.set(dir, PackageManagerDetector.hintIn(dir, quiet))
      return known.get(dir)
    })
    return detected ?? null
  }

  /** The package manager that the files in `dir` name. Null when no folder above it counts either. */
  private static hintIn(dir: string, quiet: boolean): PackageManagerInfo | null | undefined {
    // 1. packageManager field in package.json, 2. lock files
    const found =
      PackageManagerDetector.detectFromPackageJson(dir) ??
      PackageManagerDetector.detectFromLockFiles(dir, quiet)
    if (found) return found
    // 3. Without a lockfile, the file that only pnpm reads: npm would know neither the members
    // nor the catalogs in it.
    if (existsSync(join(dir, PNPM_WORKSPACE_FILE))) return PACKAGE_MANAGERS.pnpm

    // Never look above the repository root (`.git` is a file in worktrees and submodules).
    return existsSync(join(dir, '.git')) ? null : undefined
  }

  /**
   * Detect from package.json packageManager field
   */
  private static detectFromPackageJson(cwd: string): PackageManagerInfo | null {
    try {
      const manifest = readOptionalFile<PackageJson>(join(cwd, 'package.json'), 'JSON', JSON.parse)
      // Parse format: "pnpm@10.28.1" or "npm@9.0.0+sha512.abc..."
      const match = manifest?.packageManager?.match(/^(npm|yarn|pnpm|bun)(@|$)/)
      return match ? PACKAGE_MANAGERS[match[1] as PackageManager] : null
    } catch {
      return null // Invalid package.json, continue to lock file detection
    }
  }

  /**
   * Detect from lock files (with priority and recency)
   */
  private static detectFromLockFiles(cwd: string, quiet: boolean): PackageManagerInfo | null {
    const existingLocks = LOCK_FILES.map(({ file, pm }) => ({
      pm: PACKAGE_MANAGERS[pm],
      path: join(cwd, file),
    }))
      .filter(({ path }) => existsSync(path))
      .map(({ pm, path }) => ({
        pm,
        path,
        mtime: statSync(path).mtime.getTime(),
      }))

    if (existingLocks.length === 0) {
      return null
    }

    // If multiple lock files, use most recently modified
    if (existingLocks.some(({ pm }) => pm !== existingLocks[0].pm)) {
      // stderr so it never corrupts --json output on stdout.
      if (!quiet) {
        console.error(
          chalk.yellow(
            '⚠️  Multiple lock files detected. Using most recently modified. Consider cleaning up unused lock files.'
          )
        )
      }
      existingLocks.sort((a, b) => b.mtime - a.mtime)
    }

    return existingLocks[0].pm
  }

  /**
   * Get package manager info by name
   */
  static getInfo(name: PackageManager): PackageManagerInfo {
    return PACKAGE_MANAGERS[name]
  }

  /**
   * The package manager for a run: the explicit override when given, else detected from `cwd`.
   * Shared by the interactive and headless runners so both resolve it identically.
   */
  static resolve(
    options?: Pick<UpgradeOptions, 'cwd' | 'packageManager'>,
    { quiet = false } = {}
  ): PackageManagerInfo {
    return options?.packageManager
      ? PackageManagerDetector.getInfo(options.packageManager)
      : PackageManagerDetector.detect(options?.cwd || process.cwd(), { quiet })
  }
}

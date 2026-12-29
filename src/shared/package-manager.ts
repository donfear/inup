import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import chalk from 'chalk'
import semver from 'semver'
import { findUp } from './fs/find-up'
import { readOptionalText, readPackageJson } from './fs/io'
import type { PackageManager, PackageManagerInfo, UpgradeOptions } from './types'

/**
 * Lock files in detection priority order — the single table both `detect()` and each
 * manager's `lockFile` read from. A manager's first entry is its current format.
 */
const LOCK_FILES: ReadonlyArray<{ file: string; pm: PackageManager }> = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  // Bun >= 1.2 writes a text `bun.lock`; older versions wrote the binary `bun.lockb`.
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'package-lock.json', pm: 'npm' },
]

function primaryLockFile(pm: PackageManager): string {
  // Every manager has an entry above, so find() never misses.
  return (LOCK_FILES.find((entry) => entry.pm === pm) as { file: string }).file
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

// biome-ignore lint/complexity/noStaticOnlyClass: intentional namespace-style API used throughout the codebase
export class PackageManagerDetector {
  /**
   * Detect package manager from packageManager field or lock files, in `cwd` or the
   * nearest parent that has either — a workspace member has no lockfile of its own.
   */
  static detect(cwd: string = process.cwd()): PackageManagerInfo {
    const detected = PackageManagerDetector.find(cwd)
    if (detected) {
      return detected
    }

    // Fallback to npm. Warn on stderr so it never corrupts --json output on stdout.
    console.error(
      chalk.yellow(
        '⚠️  No package manager detected. Defaulting to npm. Consider adding a "packageManager" field to your package.json.'
      )
    )
    return PACKAGE_MANAGERS.npm
  }

  /** What `detect` finds, without its warnings and its fallback to npm: for reading config. */
  static detectQuietly(cwd: string): PackageManager | undefined {
    return PackageManagerDetector.find(cwd, { quiet: true })?.name
  }

  /** The version in `packageManager` of the package.json in `dir`, when that names `name`. */
  static declaredVersion(dir: string, name: PackageManager): string | undefined {
    try {
      const { packageManager } = readPackageJson(join(dir, 'package.json'))
      const declared = /^(\w+)@(\d.*)/.exec(packageManager ?? '')
      return declared?.[1] === name ? declared[2] : undefined
    } catch {
      return undefined // No package.json, or an invalid one.
    }
  }

  /**
   * The version of `name` that the project in `dir` uses, where it can be told without running it:
   * from `packageManager`, and for Yarn also from the format of the lockfile, which tells only 1, 2
   * (or 3) and 4 apart. Files that can't be read tell nothing.
   */
  static usedVersion(dir: string, name: PackageManager): string | undefined {
    const declared = PackageManagerDetector.declaredVersion(dir, name)
    if (declared) return semver.coerce(declared)?.version
    if (name !== 'yarn') return undefined
    try {
      const lockfile = readOptionalText(join(dir, 'yarn.lock'))
      if (!lockfile) return undefined
      if (lockfile.includes('# yarn lockfile v1')) return '1.0.0'
      const format = /^__metadata:\s+version: (\d+)/m.exec(lockfile)?.[1]
      return Number(format) >= 7 ? '4.0.0' : '2.0.0'
    } catch {
      return undefined
    }
  }

  private static find(cwd: string, { quiet = false } = {}): PackageManagerInfo | null {
    const start = resolve(cwd)
    const home = homedir()
    const detected = findUp<PackageManagerInfo | null>(start, (dir) => {
      // A lockfile in the home directory is a stray from an install run there, not this project's.
      if (dir === home && dir !== start) return null

      // 1. packageManager field in package.json, 2. lock files
      const found =
        PackageManagerDetector.detectFromPackageJson(dir) ??
        PackageManagerDetector.detectFromLockFiles(dir, quiet)
      if (found) return found

      // Never look above the repository root (`.git` is a file in worktrees and submodules).
      return existsSync(join(dir, '.git')) ? null : undefined
    })
    return detected ?? null
  }

  /**
   * Detect from package.json packageManager field
   */
  private static detectFromPackageJson(cwd: string): PackageManagerInfo | null {
    const packageJsonPath = join(cwd, 'package.json')
    if (!existsSync(packageJsonPath)) {
      return null
    }

    try {
      const packageJson = readPackageJson(packageJsonPath)

      if (packageJson.packageManager) {
        // Parse format: "pnpm@10.28.1" or "npm@9.0.0+sha512.abc..."
        const match = packageJson.packageManager.match(/^(npm|yarn|pnpm|bun)(@|$)/)
        if (match) {
          const pmName = match[1] as PackageManager
          return PACKAGE_MANAGERS[pmName]
        }
      }
    } catch {
      // Invalid package.json, continue to lock file detection
    }

    return null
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
    if (existingLocks.length > 1) {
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
  static resolve(options?: Pick<UpgradeOptions, 'cwd' | 'packageManager'>): PackageManagerInfo {
    return options?.packageManager
      ? PackageManagerDetector.getInfo(options.packageManager)
      : PackageManagerDetector.detect(options?.cwd || process.cwd())
  }

  /**
   * Find workspace root for any package manager
   */
  static findWorkspaceRoot(
    cwd: string = process.cwd(),
    packageManager: PackageManager
  ): string | null {
    const pmInfo = PACKAGE_MANAGERS[packageManager]

    const root = findUp(cwd, (dir) => {
      // The filesystem root itself is never treated as a workspace root.
      if (dirname(dir) === dir) return undefined
      return PackageManagerDetector.isWorkspaceRoot(dir, pmInfo) ? dir : undefined
    })
    return root ?? null
  }

  /**
   * The directory whose install covers `dir`: the root of the workspace above it, whichever package
   * manager it is for, or `dir` itself. A lockfile on the way up belongs to a project of its own,
   * such as an example inside of a monorepo.
   */
  static findProjectRoot(dir: string): string {
    const root = findUp(dir, (above) => {
      // The filesystem root itself is never treated as a workspace root.
      if (dirname(above) === above) return undefined
      const { pnpm, npm } = PACKAGE_MANAGERS
      if ([pnpm, npm].some((pm) => PackageManagerDetector.isWorkspaceRoot(above, pm))) return above
      return LOCK_FILES.some(({ file }) => existsSync(join(above, file))) ? dir : undefined
    })
    return resolve(root ?? dir)
  }

  private static isWorkspaceRoot(dir: string, pmInfo: PackageManagerInfo): boolean {
    // Check for package manager-specific workspace file
    if (pmInfo.workspaceFile) {
      return existsSync(join(dir, pmInfo.workspaceFile))
    }

    // Check for package.json with workspaces field
    const packageJsonPath = join(dir, 'package.json')
    if (!existsSync(packageJsonPath)) return false
    try {
      const { workspaces } = readPackageJson(packageJsonPath)

      // Check if workspaces field exists and is non-empty
      if (workspaces) {
        if (Array.isArray(workspaces) && workspaces.length > 0) {
          return true
        } else if (
          typeof workspaces === 'object' &&
          !Array.isArray(workspaces) &&
          workspaces.packages &&
          workspaces.packages.length > 0
        ) {
          // Yarn berry format: { packages: [...] }
          return true
        }
      }
    } catch {
      // Invalid package.json, continue searching
    }
    return false
  }
}

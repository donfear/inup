import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { findUp } from './fs/find-up'
import { readOptionalFile } from './fs/io'
import { isWithin, realFolder } from './fs/paths'
import { hasLockFile, PackageManagerDetector } from './package-manager'
import type { PackageManager, PackageManagerInfo } from './types'
import { findListingRoot, findPnpmWorkspace, findWorkspaceRoot, isUnlisted } from './workspace'

/** Where a project is installed, and with what. */
export interface InstallPlace {
  /** The folder that is installed: the root of the project's workspace, or its own. */
  dir: string
  /** The folder the command has to be started in. */
  cwd: string
  packageManager: PackageManagerInfo
  /** The install that may change the lockfile. */
  command: string
  /** Why no install runs here, though the versions are written. */
  skipped?: 'never installed' | 'refused by Yarn'
}

export interface InstallPlacesOptions {
  /** The folder inup is started in, or the one that `--dir` names. */
  cwd?: string
  /** `--package-manager`: every project uses the package manager of the run. */
  forAll?: boolean
}

/**
 * Decides for each project of a run where it is installed and with which package manager, as the
 * package managers themselves do: a member of a workspace at the workspace's root, any other
 * project in its own folder, whatever lockfile lies above it. Templates and fixtures in a workspace,
 * which nobody ever installed, stay that way: an upgrade doesn't add files to a repository.
 *
 * The answers stay the same for the whole run, even when a lockfile appears during it.
 */
export class InstallPlaces {
  private readonly byProject = new Map<string, InstallPlace>()
  private readonly byRoot = new Map<string, InstallPlace>()
  private readonly managers = new Map<string, PackageManagerInfo>()
  private readonly modernYarn = new Map<string, boolean>()
  private readonly files = new Map<string, { value?: unknown; error?: unknown }>()

  private readonly startedIn: string
  private readonly forAll: boolean

  /** `packageManager` is the one of the run. It is for the projects that name none. */
  constructor(
    private readonly packageManager: PackageManagerInfo,
    { cwd = process.cwd(), forAll = false }: InstallPlacesOptions = {}
  ) {
    this.startedIn = realFolder(resolve(cwd))
    this.forAll = forAll
  }

  /** The place of the project in `projectDir`. Projects that share one get the same object. */
  of(projectDir: string): InstallPlace {
    const dir = resolve(projectDir)
    let place = this.byProject.get(dir)
    if (!place) {
      const root = this.workspaceRoot(dir) ?? dir
      place = this.byRoot.get(root)
      if (!place) {
        // The same folder may be reached through a link.
        const real = realFolder(root)
        place = this.byRoot.get(real) ?? this.placeAt(root, dir)
        this.byRoot.set(real, place)
        this.byRoot.set(root, place)
      }
      this.byProject.set(dir, place)
    }
    return place
  }

  private placeAt(root: string, member: string): InstallPlace {
    const packageManager = this.packageManagerOf(root)
    const command = packageManager.writeInstallCommand ?? packageManager.installCommand
    const place: InstallPlace = { dir: root, cwd: root, packageManager, command }
    if (this.wasNeverInstalled(realFolder(root))) {
      place.skipped = 'never installed'
      return place
    }

    switch (packageManager.name) {
      case 'pnpm': {
        // In a project that the workspace around it doesn't list, pnpm 9 and 10 install that
        // workspace and leave the project out. Newer versions need no flag, and take it.
        const real = realFolder(root)
        const around = findPnpmWorkspace(real, this.read)
        if (around && around.root !== real) place.command += ' --ignore-workspace'
        break
      }
      case 'yarn':
        if (this.yarnRefuses(root)) place.skipped = 'refused by Yarn'
        break
      default:
        // A root that is a member itself: started there, npm and Bun install the workspace above,
        // which knows nothing of the members of its members.
        if (findListingRoot(root, () => packageManager.name, this.read).root) place.cwd = member
    }
    return place
  }

  /** Inside a workspace, that is, and not when inup is started in it. */
  private wasNeverInstalled(root: string): boolean {
    if (hasLockFile(root) || existsSync(join(root, 'node_modules'))) return false
    if (isWithin(root, this.startedIn)) return false
    return isUnlisted(root, (dir) => this.packageManagerOf(dir).name, this.read)
  }

  private workspaceRoot(dir: string): string | undefined {
    const find = (from: string) =>
      findWorkspaceRoot(from, (root) => this.packageManagerOf(root).name, this.read)
    let root = find(dir)
    if (!root || !this.isModernYarn(root)) return root
    // Yarn 2 and newer know workspaces within workspaces: all share the outermost lockfile.
    for (let outer = find(root); outer && this.isModernYarn(outer); outer = find(outer)) {
      root = outer
    }
    return root
  }

  /** Yarn 2 and newer take a project without a yarn.lock for a part of the one above it. */
  private yarnRefuses(dir: string): boolean {
    const declares = PackageManagerDetector.declaredVersion(dir, 'yarn')
    if (declares || existsSync(join(dir, 'yarn.lock'))) return false
    return this.isModernYarn(dirname(dir))
  }

  private isModernYarn(dir: string): boolean {
    if (this.packageManagerOf(dir).name !== 'yarn') return false
    let isModern = this.modernYarn.get(dir)
    if (isModern === undefined) {
      const major = findUp(dir, (above) => PackageManagerDetector.majorVersion(above, 'yarn'))
      isModern = major !== undefined && major > 1
      this.modernYarn.set(dir, isModern)
    }
    return isModern
  }

  private packageManagerOf(dir: string): PackageManagerInfo {
    let found = this.managers.get(dir)
    if (!found) {
      const name: PackageManager | undefined = this.forAll
        ? undefined
        : PackageManagerDetector.detectQuietly(dir)
      found = name ? PackageManagerDetector.getInfo(name) : this.packageManager
      this.managers.set(dir, found)
    }
    return found
  }

  /** Reads each file once: all members of a workspace ask for the same ones. */
  private readonly read: typeof readOptionalFile = <T>(
    file: string,
    format: string,
    parse: (text: string) => unknown
  ) => {
    let known = this.files.get(file)
    if (!known) {
      try {
        known = { value: readOptionalFile(file, format, parse) }
      } catch (error) {
        known = { error }
      }
      this.files.set(file, known)
    }
    if (known.error) throw known.error
    return known.value as T | null
  }
}

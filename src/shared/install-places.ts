import { existsSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { readOptionalFile } from './fs/io'
import {
  findLinks,
  isPassedOver,
  type Link,
  memberLink,
  pathsThrough,
  sortedLinks,
} from './fs/links'
import { isWithin, realFolder } from './fs/paths'
import { type LockedFolders, readLockedFolders } from './lockfile-folders'
import { type FolderHints, hasLockFile, PackageManagerDetector } from './package-manager'
import { declaredVersion, yarnVersion } from './package-manager-version'
import type { PackageJson, PackageManager, PackageManagerInfo } from './types'
import {
  canHoldMembers,
  type FoundWorkspace,
  findListingRoot,
  findPnpmWorkspace,
  findWorkspaces,
  findWorkspacesAround,
  type ProjectPath,
} from './workspace'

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
  skipped?: NotInstalledReason
}

export type NotInstalledReason = 'neverInstalled' | 'membershipUnknown' | 'refusedByYarn'

/** A place that was never installed, as far as anybody can tell. Nothing runs there. */
const isAbsent = ({ skipped }: InstallPlace) =>
  skipped === 'neverInstalled' || skipped === 'membershipUnknown'

/** A workspace that has a project in it, and the path by which it has it. */
interface WorkspaceOf extends FoundWorkspace {
  member: string
}

/** What a scan of a folder tells about the links in it. */
export interface ScannedLinks {
  links: Link[]
  /** The folders whose name kept the scan from reading them, such as `lib`. */
  unread: string[]
}

const looksForMembersIn = ({ root, globs }: { root: string; globs: string[] }, folder: string) =>
  canHoldMembers(relative(root, folder).split(sep).join('/'), globs)

export interface InstallPlacesOptions {
  /** The folder inup is started in, or the one that `--dir` names. */
  cwd?: string
  /** `--package-manager`: every project uses the package manager of the run. */
  forAll?: boolean
}

/**
 * Decides for each project of a run where it is installed and with which package manager, as the
 * package managers themselves do: a member of a workspace at the workspace's root, any other
 * project in its own folder. A member is what the workspace lists, or what its lockfile names: the
 * latter is what the package manager really made of the list. Templates and fixtures in a workspace,
 * which nobody ever installed, stay that way: an upgrade doesn't add files to a repository.
 *
 * The answers stay the same for the whole run, even when a lockfile appears during it.
 */
export class InstallPlaces {
  private readonly byProject = new Map<string, InstallPlace[]>()
  private readonly byRoot = new Map<string, InstallPlace>()
  private readonly rootsByFolder = new Map<string, WorkspaceOf[]>()
  private readonly managers = new Map<string, PackageManagerInfo>()
  private readonly hints: FolderHints = new Map()
  private readonly realPaths = new Map<string, string>()
  private readonly files = new Map<string, { value?: unknown; error?: unknown }>()
  private readonly lockfiles = new Map<string, LockedFolders | null>()
  private readonly lockedRealFolders = new Map<string, Map<string, string>>()
  private links?: Link[]
  private scanned?: ScannedLinks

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

  /**
   * What the scan saw of the links in the folder inup is started in, to be told before the first
   * question, which reads all of that folder otherwise. In a repository with a lot of build output
   * that takes seconds, in which the picker doesn't react.
   *
   * Links in folders that are hidden or excluded are not among them. Where one of those makes a
   * project a member, the lockfile still says so.
   */
  knowLinks(scanned: ScannedLinks): void {
    this.scanned = scanned
  }

  /**
   * Every place that has the dependencies of the package.json in `projectDir` in its lockfile. That is
   * one, except for a project that several workspaces list, or a package.json that is linked. Projects
   * that share a place get the same object. One that was never installed has a skipped place only.
   */
  of(projectDir: string): InstallPlace[] {
    const dir = resolve(projectDir)
    let places = this.byProject.get(dir)
    if (!places) {
      const all = new Set(this.foldersOf(dir).flatMap((folder) => this.placesOf(folder)))
      const installed = [...all].filter((place) => !isAbsent(place))
      places = installed.length > 0 ? installed : [...all]
      this.byProject.set(dir, places)
    }
    return places
  }

  /**
   * The real folder of the project, and the last one above it that an install can put packages in for
   * it. That is its own when nothing above belongs to it.
   */
  reachOf(projectDir: string): { directory: string; root: string } {
    const directory = this.real(resolve(projectDir))
    const roots = this.of(projectDir).map(({ dir }) => this.real(dir))
    const around = roots.filter((root) => isWithin(root, directory))
    const [root = directory] = around.sort((a, b) => a.length - b.length)
    return { directory, root }
  }

  /** Why the versions in `projectDir` are written without any install, when that is so. */
  whyNotInstalled(projectDir: string): NotInstalledReason | undefined {
    const [{ skipped }, ...others] = this.of(projectDir)
    return others.every((place) => place.skipped) ? skipped : undefined
  }

  /** The project's folder, and with a package.json that is linked those of the links as well. */
  private foldersOf(dir: string): string[] {
    const own = join(dir, 'package.json')
    const manifest = this.real(own)
    const links = this.findLinks().filter(({ target }) => target === manifest)
    const files = [own, manifest, ...links.map(({ path }) => path)]
    const folders = files
      .filter((file) => basename(file) === 'package.json')
      .map((file) => this.real(dirname(file)))
    const projects = [...new Set(folders)]
    if (projects.length === 1) return [dir]
    // Such as the root and `config/`, which only holds the file.
    const used = projects.filter(
      (folder) => this.workspacesOf(folder).length > 0 || this.isInstalled(folder)
    )
    return used.length > 0 ? used : projects
  }

  private placesOf(folder: string): InstallPlace[] {
    const workspaces = this.workspacesOf(folder)
    const places = workspaces.map(({ root, member }) => this.placeAt(root, member))
    const isExcluded = workspaces.some(({ excludes }) => excludes) && hasLockFile(folder)
    if (workspaces.length === 0 || isExcluded) places.unshift(this.placeAt(folder, folder))
    return places
  }

  /** The place of all projects that are installed at `root`. */
  private placeAt(root: string, member: string): InstallPlace {
    const real = this.real(root)
    let place = this.byRoot.get(real)
    if (!place) {
      place = this.describe(root, member)
      this.byRoot.set(real, place)
    }
    return place
  }

  private describe(root: string, member: string): InstallPlace {
    const packageManager = this.packageManagerOf(root)
    const command = packageManager.writeInstallCommand ?? packageManager.installCommand
    const place: InstallPlace = { dir: root, cwd: root, packageManager, command }
    if (this.wasNeverInstalled(root)) {
      place.skipped = this.isUntold(root) ? 'membershipUnknown' : 'neverInstalled'
      return place
    }

    switch (packageManager.name) {
      case 'pnpm': {
        // In a project that the workspace around it doesn't list, pnpm 9 and 10 install that
        // workspace and leave the project out. Newer versions need no flag, and take it.
        const real = this.real(root)
        const around = findPnpmWorkspace(real, this.read)
        if (around && around.root !== real) place.command += ' --ignore-workspace'
        break
      }
      case 'yarn':
        if (this.yarnRefuses(root)) place.skipped = 'refusedByYarn'
        break
      default:
        // A root that is a member itself: started there, npm and Bun install the workspace above,
        // which knows nothing of the members of its members. A member that is a link is no help: a
        // process started in it is somewhere else.
        if (
          findListingRoot(root, () => packageManager.name, this.read).root &&
          isWithin(this.real(root), this.real(member))
        ) {
          place.cwd = member
        }
    }
    return place
  }

  /** Whether an install was run in `folder`, or inup is started there. */
  private isInstalled(folder: string): boolean {
    if (hasLockFile(folder) || isWithin(this.real(folder), this.startedIn)) return true
    // In a member it comes from the install of the workspace, too.
    return existsSync(join(folder, 'node_modules')) && this.workspacesAbove(folder).length === 0
  }

  /** Inside a workspace, that is: other projects are installed all the same. */
  private wasNeverInstalled(root: string): boolean {
    const isInside =
      this.workspacesAbove(root).length > 0 ||
      findWorkspacesAround(this.real(root), this.read).length > 0
    return isInside && !this.isInstalled(root)
  }

  private workspacesAbove(folder: string): WorkspaceOf[] {
    const real = this.real(folder)
    return this.workspacesOf(folder).filter(({ root }) => this.real(root) !== real)
  }

  /** The workspaces that have the project in `folder` in them, by any path that leads to it. */
  private workspacesOf(folder: string): WorkspaceOf[] {
    let found = this.rootsByFolder.get(folder)
    if (!found) {
      // Two workspaces can have each other for a member.
      this.rootsByFolder.set(folder, [])
      const real = this.real(folder)
      const paths = [
        ...[...new Set([folder, real])].map((path) => ({ path })),
        ...pathsThrough(this.findLinks(), real),
      ]
      found = paths.flatMap((member) => {
        const [nearest, ...others] = findWorkspaces(
          member,
          (root) => this.packageManagerOf(root).name,
          this.read
        )
        // An outer workspace may list everything, and still never have been installed.
        const inUse = nearest ? [nearest, ...others.filter(({ root }) => hasLockFile(root))] : []
        return inUse.map(({ root, excludes }) => {
          return { root: this.outermost(root), excludes, member: member.path }
        })
      })
      // The globs can be read in another way than the package manager reads them.
      if (found.every(({ root }) => this.real(root) === real)) {
        found.push(...this.lockedIn(folder, paths))
      }
      this.rootsByFolder.set(folder, found)
    }
    return found
  }

  /**
   * The workspaces whose lockfile has the project in `folder`, though their globs don't seem to. Like
   * a project that Yarn 1 excludes, it is installed in its own folder too when it has a lockfile.
   */
  private lockedIn(folder: string, paths: ProjectPath[]): WorkspaceOf[] {
    const around = paths.flatMap(({ path }) => findWorkspacesAround(path, this.read))
    const roots = new Set(around.map(({ root }) => root))
    return [...roots].flatMap((root) => {
      const member = this.lockedPath(root, folder, paths)
      return member ? [{ root: this.outermost(root), excludes: true, member }] : []
    })
  }

  /** The path by which the lockfile in `root`, or what it installed, has the project in `folder`. */
  private lockedPath(root: string, folder: string, paths: ProjectPath[]): string | undefined {
    const real = this.real(folder)
    const locked = this.lockfileOf(root)
    if (locked) {
      const names = new Set(locked.folders)
      const named = paths.find(({ path }) => names.has(relative(root, path).split(sep).join('/')))
      // Else under another name: behind another link, or in another case.
      const found = named?.path ?? this.realFoldersOf(root, locked).get(real)
      if (found || locked.namesMembers) return found
    }
    // Where no lockfile says it, the package manager still links its members at the root.
    const link = memberLink(root, folder, this.nameOf(folder))
    return this.real(link) === real ? link : undefined
  }

  private lockfileOf(root: string): LockedFolders | null {
    let locked = this.lockfiles.get(root)
    if (locked === undefined) {
      locked = readLockedFolders(root, this.packageManagerOf(root).name)
      this.lockfiles.set(root, locked)
    }
    return locked
  }

  private realFoldersOf(root: string, { folders }: LockedFolders): Map<string, string> {
    let known = this.lockedRealFolders.get(root)
    if (!known) {
      // Not `this.real`, which takes a name below the start for the one on the disk.
      known = new Map(folders.map((name) => [realFolder(join(root, name)), join(root, name)]))
      this.lockedRealFolders.set(root, known)
    }
    return known
  }

  private nameOf(folder: string): unknown {
    try {
      const file = join(folder, 'package.json')
      return this.read<PackageJson>(file, 'JSON', JSON.parse)?.name
    } catch {
      return undefined
    }
  }

  /** Whether a workspace around the project could have it, in a lockfile that doesn't say. */
  private isUntold(root: string): boolean {
    if (this.workspacesAbove(root).length > 0) return false
    return findWorkspacesAround(this.real(root), this.read).some(
      (around) => this.lockfileOf(around.root)?.namesMembers === false
    )
  }

  /** Yarn 2 and newer know workspaces within workspaces: all share the outermost lockfile. */
  private outermost(root: string): string {
    if (!this.isModernYarn(root)) return root
    const outer = this.workspacesOf(root).find((workspace) => this.isModernYarn(workspace.root))
    return outer?.root ?? root
  }

  /**
   * The links that can lead to a project: those in the folder inup is started in, and in the
   * workspaces around it those where they look for members.
   */
  private findLinks(): Link[] {
    this.links ??= [
      ...(this.scanned ? this.linksOfScan(this.scanned) : findLinks(this.startedIn)),
      ...findWorkspacesAround(this.startedIn, this.read).flatMap((workspace) =>
        findLinks(
          workspace.root,
          (folder) => folder !== this.startedIn && looksForMembersIn(workspace, folder)
        )
      ),
    ]
    return this.links
  }

  /** With those in the folders that the scan left unread, where a workspace looks for members. */
  private linksOfScan({ links, unread }: ScannedLinks): Link[] {
    const others = unread.flatMap((top) => {
      const workspaces = findWorkspacesAround(top, this.read)
      const enters = (folder: string) =>
        workspaces.some((workspace) => looksForMembersIn(workspace, folder))
      return enters(top) ? findLinks(top, enters) : []
    })
    return sortedLinks([...links, ...others])
  }

  /**
   * `realFolder`, asked once, and not at all below the folder inup is started in: that one is real, and
   * all links in it are known. With thousands of projects that is most of the time this class takes.
   */
  private real(path: string): string {
    let real = this.realPaths.get(path)
    if (real === undefined) {
      const isBelow = path.startsWith(this.startedIn + sep)
      const names = isBelow ? path.slice(this.startedIn.length).split(sep) : []
      if (!isBelow || names.some(isPassedOver)) real = realFolder(path)
      else {
        const folder = dirname(path)
        const parent = this.real(folder)
        real =
          parent === folder
            ? (this.findLinks().find((link) => link.path === path)?.target ?? path)
            : this.real(join(parent, basename(path)))
      }
      this.realPaths.set(path, real)
    }
    return real
  }

  /** Yarn 2 and newer take a project without a yarn.lock for a part of the one above it. */
  private yarnRefuses(dir: string): boolean {
    if (declaredVersion(dir, 'yarn', this.read) || existsSync(join(dir, 'yarn.lock'))) return false
    return this.isModernYarn(dirname(dir))
  }

  private isModernYarn(dir: string): boolean {
    return this.packageManagerOf(dir).name === 'yarn' && (yarnVersion(dir, this.read) ?? 1) > 1
  }

  /** The package manager of the folder `dir`, or the one of the run. */
  packageManagerOf(dir: string): PackageManagerInfo {
    let found = this.managers.get(dir)
    if (!found) {
      const name: PackageManager | undefined = this.forAll
        ? undefined
        : PackageManagerDetector.detectQuietly(dir, this.hints)
      found = name ? PackageManagerDetector.getInfo(name) : this.packageManager
      this.managers.set(dir, found)
    }
    return found
  }

  /** Reads each file once: all members of a workspace ask for the same ones. */
  readonly read: typeof readOptionalFile = <T>(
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

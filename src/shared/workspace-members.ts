import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import semver from 'semver'
import { findUp } from './fs/find-up'
import type { FolderReader } from './fs/folders'
import { manifestReader } from './fs/io'
import { isWithin } from './fs/paths'
import type { InstallPlaces } from './install-places'
import { PNPM_WORKSPACE_FILE } from './pnpm-catalogs'
import type { DependencyType } from './types'
import { isSimpleVersionSpecifier } from './versions'
import { findMembers, findWorkspaces, findWorkspacesAround } from './workspace'
import { linksByVersion } from './workspace-linking'

/**
 * The folder furthest up that is still part of the project in `folder`, as in the search for its
 * package manager: the root of the repository, and without one the folder below the home folder.
 */
function topOfProject(folder: string): string {
  const home = homedir()
  let top = folder
  findUp(folder, (dir) => {
    if (dir === home && dir !== folder) return true
    top = dir
    // `.git` is a file in worktrees and submodules.
    return existsSync(join(dir, '.git')) || undefined
  })
  return top
}

/** A package of a workspace, as its package.json describes it. */
interface Member {
  folder: string
  version?: string
  private: boolean
}

interface Workspace {
  packageManager: string
  /** By name. pnpm allows several with one name. */
  members: Map<string, Member[]>
  /** Whether it links a member for a version that the member has. Undefined when nobody can tell. */
  links?: boolean
}

/**
 * What becomes of a dependency by version that has the name of a member of the workspace:
 * `linked` takes the member, so there is nothing to look up. `registry` means the package manager
 * asks the registry for the name, so inup does too. `withheld` means the range fits the member, so
 * the project's own package is meant, but it is private and not linked, or nobody can tell whether it
 * is linked: the name is kept from the registry.
 */
export type MemberUse = 'linked' | 'registry' | 'withheld'

const compareText = (a: string, b: string) => Number(a > b) - Number(a < b)
const shown = (from: string, path: string) => relative(from, path).split(sep).join('/') || '.'

/**
 * The members of the workspaces that a run comes upon, and what each dependency by version on one of
 * them is to the package manager. A name that is a member's must not go to a registry before this is
 * known: the registry's package of that name may be a stranger's.
 */
export class WorkspaceMembers {
  private readonly loading = new Map<string, Promise<void>>()
  private readonly workspaces = new Map<string, Workspace>()
  /** Of all members: almost every dependency is on none of them, and there are many. */
  private readonly names = new Set<string>()
  private readonly rootsByFolder = new Map<string, string[]>()
  /** The workspaces around the folders that lie in one: the same for all that lie next to it. */
  private readonly aroundIn = new Map<string, string[]>()
  /** Folders whose package.json has `workspaces`. */
  private readonly declaring = new Set<string>()
  /** The names that were linked in at least one place. */
  readonly linked = new Set<string>()
  private readonly withheld = new Set<string>()
  private readonly fetched = new Set<string>()

  /**
   * `cwd` is the folder that messages name the files from. Whoever reads the members' package.json
   * files too passes the same `readManifest`, and whoever walks their folders the same `readFolder`.
   */
  constructor(
    private readonly places: InstallPlaces,
    private readonly cwd: string,
    private readonly readManifest = manifestReader(),
    private readonly readFolder?: FolderReader
  ) {}

  /**
   * Reads the members of every workspace of the project in `folder`, and of those in whose folder it
   * lies without being listed. To be done before `use`, and
   * `declaresMembers` says that the package.json there has `workspaces`.
   */
  async load(folder: string, declaresMembers = false): Promise<void> {
    if (declaresMembers) {
      this.declaring.add(folder)
      this.rootsByFolder.delete(folder)
    }
    const around = this.rootsAround(folder)
    // Every workspace of the folder is one around it or its own. Where all of those are read, or on
    // their way, there is nothing to find out: thousands of members can lie under one root.
    const isKnown =
      !declaresMembers &&
      around.every((root) => this.loading.has(root)) &&
      !existsSync(join(folder, PNPM_WORKSPACE_FILE))
    await Promise.all(
      (isKnown ? around : this.rootsToRead(folder, around)).map((root) => {
        let loading = this.loading.get(root)
        if (!loading) {
          loading = this.read(root)
          this.loading.set(root, loading)
        }
        return loading
      })
    )
  }

  /** The workspaces in whose folder `folder` lies. */
  private rootsAround(folder: string): string[] {
    const parent = dirname(folder)
    let around = this.aroundIn.get(parent)
    if (!around) {
      around = findWorkspacesAround(folder, this.places.read).map(({ root }) => root)
      this.aroundIn.set(parent, around)
    }
    return around
  }

  /** The workspaces of `folder`, and those around it as far as the project goes. */
  private rootsToRead(folder: string, around: string[]): string[] {
    const roots = this.rootsOf(folder)
    // A workspace that doesn't list the folder counts only as far as the project goes.
    let others = around.filter((root) => !roots.includes(root))
    if (others.length > 0) {
      const top = topOfProject(folder)
      others = others.filter((root) => isWithin(top, root))
    }
    return [...roots, ...others]
  }

  /** The workspaces that the project in `folder` is in, or is the root of. */
  private rootsOf(folder: string): string[] {
    let roots = this.rootsByFolder.get(folder)
    if (!roots) {
      const found = findWorkspaces(
        { path: folder },
        (root) => this.places.packageManagerOf(root).name,
        this.places.read
      )
      // The root of a workspace declares its members, too. findWorkspaces says so only for pnpm.
      const own = this.declaring.has(folder) ? [folder] : []
      roots = [...new Set([...found.map(({ root }) => root), ...own])]
      this.rootsByFolder.set(folder, roots)
    }
    return roots
  }

  private async read(root: string): Promise<void> {
    const { name: packageManager } = this.places.packageManagerOf(root)
    const folders = await findMembers(
      root,
      packageManager,
      this.places.read,
      (links) => this.places.knowLinksOf(root, links),
      this.readFolder
    )
    if (folders.length === 0) return
    const manifests = await Promise.all(
      folders.map(async (folder) => {
        try {
          return { folder, manifest: await this.readManifest(join(folder, 'package.json')) }
        } catch {
          return undefined // Not a package, or one that the scan reports as unreadable.
        }
      })
    )
    const members = new Map<string, Member[]>()
    for (const found of manifests) {
      const { name, version, private: isPrivate } = found?.manifest ?? {}
      if (!found || typeof name !== 'string') continue
      const member = {
        folder: found.folder,
        version: typeof version === 'string' ? version : undefined,
        private: Boolean(isPrivate),
      }
      members.set(name, [...(members.get(name) ?? []), member])
      this.names.add(name)
    }
    const links = linksByVersion(root, packageManager, this.places.read)
    this.workspaces.set(root, { packageManager, members, links })
  }

  /** What the dependency on `name` at `spec`, written under `type` in the file at `path`, is. */
  use(path: string, name: string, spec: string, type?: DependencyType): MemberUse {
    if (!this.names.has(name)) return 'registry'
    const folder = dirname(path)
    const where = `\`${name}\` ${spec} in ${shown(this.cwd, path)}`
    // As the package managers match it: a prerelease only where the range names one.
    const fits = (member: Member) => semver.satisfies(member.version ?? '', spec)
    const named = this.rootsOf(folder).flatMap((root) => {
      const workspace = this.workspaces.get(root)
      if (!workspace) return []
      return (workspace.members.get(name) ?? []).map((member) => ({
        ...workspace,
        member,
        fits: fits(member),
      }))
    })

    // npm, Yarn and Bun give a package itself for its own name. pnpm asks the registry for it.
    const linked = named.some(
      ({ fits, links, member, packageManager }) =>
        fits && links === true && (member.folder !== folder || packageManager !== 'pnpm')
    )
    if (linked) {
      this.linked.add(name)
      return 'linked'
    }
    const own = named.filter(({ member }) => member.folder !== folder)

    const described = (member: Member) =>
      `${shown(this.cwd, member.folder)} ${member.version ? `is ${member.version}` : 'has no version'}`
    // Of a peer range that isn't a single version nobody is told: it says what a library works
    // with.
    const quiet = type === 'peerDependencies' && !isSimpleVersionSpecifier(spec)
    const withhold = (why: string): MemberUse => {
      if (!quiet) this.withheld.add(`${where}: ${why}`)
      return 'withheld'
    }
    const untold = own.find(({ fits, links }) => fits && links === undefined)
    if (untold) {
      return withhold(
        `${described(untold.member)}, and only "packageManager" in package.json can say ` +
          `whether this ${untold.packageManager} links it`
      )
    }
    // A private member that the range fits is kept from the registry for everything in the
    // workspace's folder. For a version it does not have, the package managers ask the registry.
    const inside = [...this.workspaces]
      .filter(([root]) => isWithin(root, folder))
      .flatMap(([, { members }]) => members.get(name) ?? [])
      .find((member) => member.private && member.folder !== folder && fits(member))
    const secret = own.find((one) => one.fits && one.member.private)?.member ?? inside
    if (secret) return withhold(`${described(secret)} and private, and is not linked here`)
    // A peer range installs nothing, so no other code comes in with it. Of a range that isn't a
    // single version nothing is asked, so there is nothing to say where it comes from.
    if (own.length > 0 && type !== 'peerDependencies' && isSimpleVersionSpecifier(spec)) {
      this.fetched.add(`${where} (${described(own[0].member)})`)
    }
    return 'registry'
  }

  /** The dependencies that were not looked up, and why. */
  get notLookedUp(): string[] {
    return [...this.withheld].sort(compareText)
  }

  /** The dependencies on a member's name that the registry serves. */
  get fromRegistry(): string[] {
    return [...this.fetched].sort(compareText)
  }
}

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import * as semver from 'semver'
import { findUp } from './fs/find-up'
import { readOptionalText, readPackageJson } from './fs/io'
import { PackageManagerDetector } from './package-manager'
import { YarnLock } from './yarn-lock'

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above, but no further than the
 * project's own root: Node.js goes on to the folders the project happens to be in, where a copy says
 * nothing about it. With Yarn Plug'n'Play there is no `node_modules`, and yarn.lock says it.
 * Undefined when it can't be told, as before the first install.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()
  private readonly roots = new Map<string, string>()
  private readonly withModules = new Map<string, boolean>()
  private readonly linked = new Map<string, boolean>()
  private readonly yarnLocks = new Map<string, YarnLock | undefined>()

  /**
   * The version that every one of the manifests has. A pnpm catalog entry is declared once and
   * installed in each package that uses it: when one has another version, or none, no single
   * version is true of the entry.
   */
  find(name: string, range: string, manifestPaths: string[]): string | undefined {
    const [first, ...others] = manifestPaths.map((path) => this.findFor(name, range, dirname(path)))
    return others.every((version) => version === first) ? first : undefined
  }

  private findFor(name: string, range: string, directory: string): string | undefined {
    const root = this.rootOf(directory)
    const nearest = findUp(directory, (dir) => {
      const version = this.versionIn(dir, name)
      return version || dir === root ? { dir, version } : undefined
    })
    if (!nearest?.version) {
      const member = relative(root, directory).replaceAll('\\', '/')
      return this.yarnLockIn(root)?.versionFor(member, name, range)
    }
    // Further up it is either hoisted from here, or it belongs to another manifest and this one is
    // not installed yet. The range can tell, unless an override ignores it.
    const { dir, version } = nearest
    const own =
      dir === directory ||
      semver.satisfies(version, range, { includePrerelease: true }) ||
      this.isInstalledMember(root, directory)
    return own ? version : undefined
  }

  /**
   * Whether the package in `directory` was installed as a member of the workspace. npm, Yarn and Bun
   * then have a link to it in the root's `node_modules`, by its name or else by that of its folder,
   * and put next to it what it can't take from there.
   */
  private isInstalledMember(root: string, directory: string): boolean {
    if (!this.linked.has(directory)) {
      this.linked.set(directory, hasLinkTo(directory, join(root, 'node_modules')))
    }
    return this.linked.get(directory) === true
  }

  private yarnLockIn(root: string): YarnLock | undefined {
    if (!this.yarnLocks.has(root)) this.yarnLocks.set(root, readYarnLock(root))
    return this.yarnLocks.get(root)
  }

  private rootOf(directory: string): string {
    const root = this.roots.get(directory) ?? PackageManagerDetector.findProjectRoot(directory)
    this.roots.set(directory, root)
    return root
  }

  private versionIn(directory: string, name: string): string | undefined {
    // With everything hoisted, most directories have none: asked once, not for each package.
    const modules = join(directory, 'node_modules')
    if (!this.withModules.has(directory)) this.withModules.set(directory, existsSync(modules))
    if (!this.withModules.get(directory)) return undefined

    const file = join(modules, name, 'package.json')
    if (!this.known.has(file)) this.known.set(file, readVersion(file))
    return this.known.get(file)
  }
}

function hasLinkTo(directory: string, modules: string): boolean {
  try {
    const { name } = readPackageJson(join(directory, 'package.json'))
    const link = join(modules, String(name ?? basename(directory)))
    return realpathSync(link) === realpathSync(directory)
  } catch {
    return false
  }
}

/** Only when Plug'n'Play was installed: the file alone can be there without an install. */
function readYarnLock(root: string): YarnLock | undefined {
  if (!existsSync(join(root, '.pnp.cjs'))) return undefined
  try {
    const { resolutions } = readPackageJson(join(root, 'package.json'))
    const text = readOptionalText(join(root, 'yarn.lock'))
    return text === null ? undefined : new YarnLock(text, Boolean(resolutions))
  } catch {
    return undefined
  }
}

function readVersion(file: string): string | undefined {
  try {
    return semver.valid(JSON.parse(readFileSync(file, 'utf-8')).version) ?? undefined
  } catch {
    return undefined
  }
}

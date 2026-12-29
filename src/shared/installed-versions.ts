import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import * as semver from 'semver'
import { findUp } from './fs/find-up'
import { readOptionalText, readPackageJson } from './fs/io'
import { memberLink } from './fs/links'
import { realFolder } from './fs/paths'
import type { InstallPlaces } from './install-places'
import { YarnLock } from './yarn-lock'

/** Where the packages of a manifest can be installed, the nearest first. */
interface Way {
  directory: string
  root: string
  /** The directories up to `root` that have a `node_modules`, and its path. */
  modules: { dir: string; path: string }[]
}

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above, but no further than where the
 * project is installed: Node.js goes on to the folders the project happens to be in, where a copy
 * says nothing about it. With Yarn Plug'n'Play there is no `node_modules`, and yarn.lock says it.
 * Undefined when it can't be told, as before the first install.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()
  private readonly withModules = new Map<string, boolean>()
  // A manifest is asked about each of its packages, and each time it is the same way up.
  private readonly ways = new Map<string, Way>()
  private readonly linked = new Map<string, boolean>()
  private readonly yarnLocks = new Map<string, YarnLock | undefined>()

  constructor(private readonly places: InstallPlaces) {}

  /**
   * The version that every one of the manifests has. A pnpm catalog entry is declared once and
   * installed in each package that uses it: when one has another version, or none, no single
   * version is true of the entry.
   */
  find(name: string, range: string, manifestPaths: string[]): string | undefined {
    const [first, ...others] = manifestPaths.map((path) => this.findFor(name, range, dirname(path)))
    return others.every((version) => version === first) ? first : undefined
  }

  private findFor(name: string, range: string, folder: string): string | undefined {
    const { directory, root, modules } = this.wayUp(folder)
    for (const { dir, path } of modules) {
      const version = this.versionIn(path, name)
      if (!version) continue
      // Further up it is either hoisted from here, or it belongs to another manifest and this one
      // is not installed yet. The range can tell, unless an override ignores it.
      const own =
        dir === directory ||
        semver.satisfies(version, range, { includePrerelease: true }) ||
        this.isInstalledMember(root, directory)
      return own ? version : undefined
    }
    const member = relative(root, directory).replaceAll('\\', '/')
    return this.yarnLockIn(root)?.versionFor(member, name, range)
  }

  private wayUp(folder: string): Way {
    let way = this.ways.get(folder)
    if (!way) {
      // Node.js looks from the real folder of a project that is linked.
      const { directory, root } = this.places.reachOf(folder)
      const modules: Way['modules'] = []
      // With everything hoisted, most directories have none.
      findUp(directory, (dir) => {
        if (this.hasModules(dir)) modules.push({ dir, path: join(dir, 'node_modules') })
        return dir === root || undefined
      })
      way = { directory, root, modules }
      this.ways.set(folder, way)
    }
    return way
  }

  private hasModules(directory: string): boolean {
    let found = this.withModules.get(directory)
    if (found === undefined) {
      found = existsSync(join(directory, 'node_modules'))
      this.withModules.set(directory, found)
    }
    return found
  }

  /**
   * Whether the package in `directory` was installed as a member of the workspace. npm, Yarn and Bun
   * then have a link to it in the root's `node_modules`, and put next to it what it can't take from
   * there.
   */
  private isInstalledMember(root: string, directory: string): boolean {
    if (!this.linked.has(directory)) {
      this.linked.set(directory, isLinkedIn(root, directory))
    }
    return this.linked.get(directory) === true
  }

  private yarnLockIn(root: string): YarnLock | undefined {
    if (!this.yarnLocks.has(root)) this.yarnLocks.set(root, readYarnLock(root))
    return this.yarnLocks.get(root)
  }

  private versionIn(modules: string, name: string): string | undefined {
    const file = join(modules, name, 'package.json')
    if (!this.known.has(file)) this.known.set(file, readVersion(file))
    return this.known.get(file)
  }
}

function isLinkedIn(root: string, directory: string): boolean {
  try {
    const { name } = readPackageJson(join(directory, 'package.json'))
    // A link that isn't there stays as it is written, which is not where the member is.
    return realFolder(memberLink(root, directory, name)) === realFolder(directory)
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

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as semver from 'semver'
import { findUp } from './fs/find-up'
import { PackageManagerDetector } from './package-manager'

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above, but no further than the
 * project's own root: Node.js goes on to the folders the project happens to be in, where a copy says
 * nothing about it. Undefined when it can't be told, as before the first install or with Yarn
 * Plug'n'Play.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()
  private readonly roots = new Map<string, string>()
  private readonly withModules = new Map<string, boolean>()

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
    if (!nearest?.version) return undefined
    // Further up it is either hoisted from here, or it belongs to another manifest and this one is
    // not installed yet. Only the range can tell. Next to the manifest an override may ignore it.
    const { dir, version } = nearest
    const own = dir === directory || semver.satisfies(version, range, { includePrerelease: true })
    return own ? version : undefined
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

function readVersion(file: string): string | undefined {
  try {
    return semver.valid(JSON.parse(readFileSync(file, 'utf-8')).version) ?? undefined
  } catch {
    return undefined
  }
}

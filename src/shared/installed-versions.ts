import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as semver from 'semver'
import { findUp } from './fs/find-up'
import type { InstallPlaces } from './install-places'

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above, but no further than where the
 * project is installed: Node.js goes on to the folders the project happens to be in, where a copy
 * says nothing about it. Undefined when it can't be told, as before the first install or with Yarn
 * Plug'n'Play.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()
  private readonly withModules = new Map<string, boolean>()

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
    // Node.js looks from the real folder of a project that is linked.
    const { directory, root } = this.places.reachOf(folder)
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

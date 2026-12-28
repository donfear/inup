import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as semver from 'semver'
import { findUp } from './fs/find-up'

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above. Undefined when that can't
 * be told, as before the first install or with Yarn Plug'n'Play.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()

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
    const nearest = findUp(directory, (dir) => {
      const version = this.versionIn(dir, name)
      return version ? { dir, version } : undefined
    })
    if (!nearest) return undefined
    // Further up it is either hoisted from here, or it belongs to another manifest and this one is
    // not installed yet. Only the range can tell. Next to the manifest an override may ignore it.
    const { dir, version } = nearest
    const own = dir === directory || semver.satisfies(version, range, { includePrerelease: true })
    return own ? version : undefined
  }

  private versionIn(directory: string, name: string): string | undefined {
    const file = join(directory, 'node_modules', name, 'package.json')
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

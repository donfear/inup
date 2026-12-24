import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as semver from 'semver'

/**
 * Which version of a package is installed, found the way Node.js finds it: in the `node_modules`
 * next to the manifest that declares it, then in each directory above. Undefined when there is
 * none, as before the first install or with Yarn Plug'n'Play.
 */
export class InstalledVersions {
  // A monorepo asks for the same hoisted package once per workspace.
  private readonly known = new Map<string, string | undefined>()

  find(name: string, manifestPath: string): string | undefined {
    return this.findFrom(dirname(manifestPath), name)
  }

  private findFrom(directory: string, name: string): string | undefined {
    const file = join(directory, 'node_modules', name, 'package.json')
    if (this.known.has(file)) return this.known.get(file)
    const parent = dirname(directory)
    const version =
      readVersion(file) ?? (parent === directory ? undefined : this.findFrom(parent, name))
    this.known.set(file, version)
    return version
  }
}

function readVersion(file: string): string | undefined {
  try {
    return semver.valid(JSON.parse(readFileSync(file, 'utf-8')).version) ?? undefined
  } catch {
    return undefined
  }
}

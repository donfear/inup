import { promises as fsPromises, readFileSync } from 'node:fs'
import { debugLog } from '../debug-logger'
import type { PackageJson } from '../types'

const BOM = '\uFEFF'

/**
 * Drop a leading UTF-8 byte order mark. Some Windows editors save package.json with one; npm
 * and Node's own loader accept it, but JSON.parse rejects it as an unexpected token.
 */
export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text
}

export function readPackageJson(path: string): PackageJson {
  try {
    const content = readFileSync(path, 'utf-8')
    return JSON.parse(stripBom(content))
  } catch (error) {
    throw new Error(`Failed to read package.json: ${error}`)
  }
}

/** In a valid JSON document: a string, with the colon after it if it is a key, or a bracket. */
const JSON_TOKEN = /("(?:[^"\\]+|\\.)*")(\s*:)?|[{}[\]]/g

/**
 * Put new versions into one section of a package.json's text, and change nothing else: parsing and
 * serializing it again would re-lay out the file, reorder keys that look like numbers and rewrite
 * escapes. `missing` names the packages the section doesn't have. Throws when `raw` isn't JSON.
 */
export function replaceDependencyVersions(
  raw: string,
  section: string,
  versions: ReadonlyMap<string, string>
): { content: string; missing: string[] } {
  // Reading the tokens below is only sound for valid JSON.
  JSON.parse(stripBom(raw))

  const found = new Map<string, { start: number; end: number; version: string }>()
  const path: string[] = []
  let key = ''
  for (const { 0: token, 1: text, 2: colon, index: start } of raw.matchAll(JSON_TOKEN)) {
    const inSection = path.length === 2 && path[1] === section
    if (token === '{' || token === '[') {
      path.push(key)
      key = ''
    } else if (token === '}' || token === ']') {
      path.pop()
    } else if (colon) {
      key = JSON.parse(text) as string
      // Of a key written twice, parsers take the last.
      if (inSection) found.delete(key)
      else if (path.length === 1 && key === section) found.clear()
    } else {
      const version = versions.get(key)
      if (inSection && version !== undefined) {
        found.set(key, { start, end: start + text.length, version })
      }
    }
  }

  let content = ''
  let copied = 0
  for (const { start, end, version } of [...found.values()].sort((a, b) => a.start - b.start)) {
    content += raw.slice(copied, start) + JSON.stringify(version)
    copied = end
  }
  return {
    content: content + raw.slice(copied),
    missing: [...versions.keys()].filter((name) => !found.has(name)),
  }
}

/** One dependency as a package.json declares it. */
export interface DeclaredDependency {
  name: string
  version: string
  type: string
  packageJsonPath: string
}

/**
 * Every dependency one package.json declares; a malformed or unreadable file declares none, and
 * `onUnreadable` hears why. When given, `localNames` also collects the manifest's own `name` — one
 * of the repo's local packages, which may never have been published.
 */
export async function collectDependenciesAsync(
  packageJsonPath: string,
  localNames?: Set<string>,
  onUnreadable?: (reason: string) => void
): Promise<DeclaredDependency[]> {
  let packageJson: PackageJson
  try {
    packageJson = JSON.parse(stripBom(await fsPromises.readFile(packageJsonPath, 'utf-8')))
  } catch (error) {
    // One line: the message may quote the file, line breaks included.
    onUnreadable?.((error as Error).message.replace(/\s+/g, ' '))
    return []
  }
  // `null` and `[]` are valid JSON, but not a manifest.
  if (typeof packageJson !== 'object' || packageJson === null || Array.isArray(packageJson)) {
    onUnreadable?.('expected a JSON object')
    return []
  }

  if (typeof packageJson.name === 'string') localNames?.add(packageJson.name)
  const deps: DeclaredDependency[] = []
  const depTypes: Array<
    'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies'
  > = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

  for (const depType of depTypes) {
    const declared = packageJson[depType]
    if (declared && typeof declared === 'object') {
      for (const [name, version] of Object.entries(declared)) {
        // `"foo": null` (or a number/object) is not a version range; one bad entry must not
        // take the whole scan down with it.
        if (typeof version !== 'string') {
          debugLog.warn(
            'DependencyCollector',
            `skipping ${depType}.${name} in ${packageJsonPath}: expected a version string, got ${JSON.stringify(version)}`
          )
          continue
        }
        deps.push({ name, version, type: depType, packageJsonPath })
      }
    }
  }

  return deps
}

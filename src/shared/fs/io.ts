import { promises as fsPromises, readFileSync } from 'node:fs'
import { debugLog } from '../debug-logger'
import { singleLine } from '../terminal/text'
import type { PackageJson } from '../types'

const BOM = '\uFEFF'

/**
 * Drop a leading UTF-8 byte order mark. Some Windows editors save package.json with one; npm
 * and Node's own loader accept it, but JSON.parse rejects it as an unexpected token.
 */
export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text
}

/** A config file that is there and can't be used. `reason` never quotes the file: it may hold a token. */
export class UnreadableFileError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string
  ) {
    super(`could not read ${file} (${reason})`)
  }
}

/**
 * The text of a config file that need not exist, or null when there is none. A folder of that name
 * is none, too: npm, pnpm and Bun pass over it. Throws only `UnreadableFileError`.
 */
export function readOptionalText(file: string): string | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = String((error as NodeJS.ErrnoException).code)
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(code)) return null
    throw new UnreadableFileError(file, code)
  }
  // UTF-16, which PowerShell's `>` writes, reads as text without a single setting in it.
  if (text.includes('\0')) throw new UnreadableFileError(file, 'it is not UTF-8 text')
  return stripBom(text)
}

/** `readOptionalText`, parsed. `format` names what the file should have been in the error. */
export function readOptionalFile<T>(
  file: string,
  format: string,
  parse: (text: string) => unknown
): T | null {
  const text = readOptionalText(file)
  if (text === null) return null
  try {
    return parse(text) as T | null
  } catch {
    throw new UnreadableFileError(file, `it is not valid ${format}`)
  }
}

/** A value from a config file where a table of settings belongs: anything else holds none. */
export function asTable(value: unknown): Record<string, unknown> {
  const isTable = typeof value === 'object' && value !== null && !Array.isArray(value)
  return isTable ? (value as Record<string, unknown>) : {}
}

/** The same where a file can't be used with anything else in that place. Nothing is an empty table. */
export function needTable(value: unknown, file: string, name: string): Record<string, unknown> {
  const table = asTable(value ?? {})
  if (table !== value && value !== undefined && value !== null) {
    throw new UnreadableFileError(file, `${name} is not a table`)
  }
  return table
}

/** A value from a config file that can't be used with anything but text in that place. */
export function needText(value: unknown, file: string, name: string): string {
  if (typeof value !== 'string') throw new UnreadableFileError(file, `${name} is not text`)
  return value
}

/** Throws one line that names the file and the reason. */
export function readPackageJson(path: string): PackageJson {
  try {
    return parseManifest(readFileSync(path, 'utf-8'))
  } catch (error) {
    throw new Error(`${path} could not be read: ${(error as Error).message}`)
  }
}

/** The package.json in `text`. Throws one line, though JSON.parse may quote the file in several. */
export function parseManifest(text: string): PackageJson {
  let manifest: unknown
  try {
    manifest = JSON.parse(stripBom(text))
  } catch (error) {
    throw new Error(singleLine((error as Error).message))
  }
  // `null` and `[]` are valid JSON, but not a manifest.
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error('expected a JSON object')
  }
  return manifest as PackageJson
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

/** The package.json at `path`, read and parsed. */
export type ReadManifest = (path: string) => Promise<PackageJson>

const readManifest: ReadManifest = async (path) =>
  parseManifest(await fsPromises.readFile(path, 'utf-8'))

/** Reads each package.json once, for those of one scan who all ask for the same ones. */
export function manifestReader(): ReadManifest {
  const known = new Map<string, Promise<PackageJson>>()
  return (path) => {
    let manifest = known.get(path)
    if (!manifest) {
      manifest = readManifest(path)
      known.set(path, manifest)
    }
    return manifest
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
  onUnreadable?: (reason: string) => void,
  onManifest?: (manifest: PackageJson) => void,
  read = readManifest
): Promise<DeclaredDependency[]> {
  let packageJson: PackageJson
  try {
    packageJson = await read(packageJsonPath)
  } catch (error) {
    onUnreadable?.((error as Error).message)
    return []
  }

  onManifest?.(packageJson)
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

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Node, YAMLParseError } from 'yaml'
import { debugLog } from './debug-logger'
import { findUp } from './fs/find-up'
import { asTable, readOptionalText, UnreadableFileError } from './fs/io'
import { writeFileAtomic } from './fs/write-atomic'

export const PNPM_WORKSPACE_FILE = 'pnpm-workspace.yaml'

/**
 * The yaml library, required when a workspace file is actually read rather than imported at
 * the top: most projects have no pnpm-workspace.yaml, and loading it costs ~10 ms per run.
 */
export function loadYaml(): typeof import('yaml') {
  return require('yaml')
}

/** Parses YAML. An error names the line and never quotes it: the file may hold a token. */
export function parseYaml(
  text: string,
  options?: { schema?: 'failsafe'; uniqueKeys?: boolean; merge?: boolean }
): unknown {
  try {
    return loadYaml().parse(text, { logLevel: 'error', ...options })
  } catch (error) {
    throw withoutQuote(error as YAMLParseError)
  }
}

/** Only a few errors, such as the one about an unknown alias, don't know their line. */
function withoutQuote({ linePos }: Partial<YAMLParseError>): SyntaxError {
  return new SyntaxError(`${linePos ? `line ${linePos[0].line}` : 'it'} is not valid YAML`)
}

/** Name pnpm gives the top-level `catalog:` map (also addressable as `catalogs.default`). */
export const DEFAULT_CATALOG = 'default'

export interface CatalogResolution {
  /** Which catalog the range came from (`default` or a named catalog). */
  catalog: string
  /** The version range declared in pnpm-workspace.yaml, e.g. `^18.2.0`. */
  range: string
}

/** `catalog:` (default) or `catalog:<name>` — the pnpm catalog protocol. */
export function isCatalogReference(version: string): boolean {
  return version.startsWith('catalog:')
}

/**
 * The catalog definitions of the nearest `pnpm-workspace.yaml`.
 *
 * Catalogs (pnpm ≥ 9.5) hoist shared version ranges out of the member
 * package.json files: a dependency declared as `"react": "catalog:"` gets its
 * actual range from this file's `catalog:` map (or `catalogs.<name>` for
 * `"catalog:<name>"` references). Upgrading such a dependency therefore means
 * editing pnpm-workspace.yaml, not the referencing package.json.
 */
export class PnpmCatalogs {
  private constructor(
    /** Absolute path of the pnpm-workspace.yaml the catalogs were read from. */
    public readonly path: string,
    /** catalog name → (package name → range). */
    private readonly catalogs: Map<string, Map<string, string>>,
    /** Why the file can't be used, and so none of its catalogs were read. */
    public readonly unusable?: string
  ) {}

  /**
   * Load catalogs from the nearest pnpm-workspace.yaml at or above `startDir`.
   * Returns null when there is none. A broken file must never break a scan: it
   * holds no catalogs, and says why.
   */
  static load(startDir: string): PnpmCatalogs | null {
    const path = findPnpmWorkspaceFile(startDir)
    if (!path) return null
    const catalogs = new Map<string, Map<string, string>>()

    try {
      const raw = (parseYaml(readOptionalText(path) ?? '') ?? {}) as Record<string, unknown>
      // pnpm stops at this, and which of the two would count nobody can say.
      if (raw.catalog != null && asTable(raw.catalogs)[DEFAULT_CATALOG] != null) {
        const twice = 'it has the default catalog twice: catalog and catalogs.default'
        return new PnpmCatalogs(path, catalogs, twice)
      }

      const addCatalog = (name: string, value: unknown) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return
        const entries = new Map<string, string>()
        for (const [pkg, range] of Object.entries(value as Record<string, unknown>)) {
          if (typeof range === 'string') entries.set(pkg, range)
        }
        if (entries.size > 0) catalogs.set(name, entries)
      }

      addCatalog(DEFAULT_CATALOG, raw.catalog)
      if (raw.catalogs && typeof raw.catalogs === 'object' && !Array.isArray(raw.catalogs)) {
        for (const [name, value] of Object.entries(raw.catalogs as Record<string, unknown>)) {
          addCatalog(name, value)
        }
      }

      return new PnpmCatalogs(path, catalogs)
    } catch (error) {
      debugLog.warn('PnpmCatalogs', `failed to parse ${path}: ${error}`)
      const why = error instanceof UnreadableFileError ? error.reason : (error as Error).message
      return new PnpmCatalogs(path, catalogs, why)
    }
  }

  /**
   * Resolve a `catalog:` / `catalog:<name>` version specifier for `packageName`
   * to the range declared in the workspace file, or null when the reference
   * points at a catalog (or entry) that does not exist.
   */
  resolve(packageName: string, versionSpecifier: string): CatalogResolution | null {
    if (!isCatalogReference(versionSpecifier)) return null
    const name = versionSpecifier.slice('catalog:'.length).trim() || DEFAULT_CATALOG
    const range = this.catalogs.get(name)?.get(packageName)
    return range === undefined ? null : { catalog: name, range }
  }

  /** Every entry declared in the given catalog (empty for unknown catalogs). */
  entriesOf(catalogName: string): Array<{ name: string; range: string }> {
    const entries = this.catalogs.get(catalogName)
    if (!entries) return []
    return Array.from(entries, ([name, range]) => ({ name, range }))
  }
}

/** One catalog entry's new range. */
export interface CatalogUpdate {
  catalog: string
  name: string
  range: string
}

/**
 * Write new ranges for catalog entries back into pnpm-workspace.yaml.
 *
 * Only the version text is replaced, at the offsets the parser reports: serializing the document
 * again would re-indent, re-wrap and re-quote the whole file, burying a one-line upgrade in the
 * diff. Entries that no longer exist in the file (edited since the scan) are never invented:
 * they are returned, so the caller can't report them as upgraded. The write is atomic, so a
 * failure part-way can't leave a truncated pnpm-workspace.yaml.
 */
export function writeCatalogUpdates(
  workspaceFilePath: string,
  updates: CatalogUpdate[]
): CatalogUpdate[] {
  const raw = readFileSync(workspaceFilePath, 'utf8')
  const { contents, errors } = loadYaml().parseDocument(raw)
  // In a broken file the offsets are guesses, and an edit could swallow the lines after it.
  if (errors.length > 0) throw withoutQuote(errors[0])

  const skipped: CatalogUpdate[] = []
  const edits: Array<{ start: number; end: number; text: string }> = []
  for (const update of updates) {
    // The default catalog may live under `catalog:` or `catalogs.default:`.
    const keyPaths =
      update.catalog === DEFAULT_CATALOG
        ? [
            ['catalog', update.name],
            ['catalogs', DEFAULT_CATALOG, update.name],
          ]
        : [['catalogs', update.catalog, update.name]]
    const node = keyPaths.map((path) => findNode(contents, path)).find((found) => found?.range)
    // `react:` without a version has a node too, of no length.
    if (!node?.range || node.range[0] === node.range[1]) {
      debugLog.warn(
        'PnpmCatalogs',
        `catalog entry ${update.catalog}:${update.name} no longer exists in ${workspaceFilePath} — skipping`
      )
      skipped.push(update)
      continue
    }
    const [start, end] = node.range
    edits.push({ start, end, text: rangeText(raw.slice(start, end), update.range) })
  }

  if (edits.length > 0) {
    // Last first, so an edit never moves the offsets of the ones still to come.
    edits.sort((a, b) => b.start - a.start)
    const next = edits.reduce(
      (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
      raw
    )
    writeFileAtomic(workspaceFilePath, next)
  }
  return skipped
}

/**
 * The value node at a key path. Keys are compared as strings because that is how `load` (and
 * pnpm) read them: the catalog in `catalogs: { 18: … }` is the number 18 in the document.
 */
function findNode(root: unknown, path: string[]): Node | undefined {
  const { isMap, isScalar } = loadYaml()
  let node = root
  for (const key of path) {
    if (!isMap(node)) return undefined
    node = node.items.find((pair) => isScalar(pair.key) && String(pair.key.value) === key)?.value
  }
  return (node as Node | null | undefined) ?? undefined
}

/** `range` written the way `original` (the source text it replaces) was: same quotes, if any. */
function rangeText(original: string, range: string): string {
  if (original.startsWith("'")) return `'${range}'`
  if (original.startsWith('"')) return `"${range}"`
  // A block scalar's text includes the line break that ends it.
  const lineBreak = /\r?\n$/.exec(original)?.[0] ?? ''
  // Unquoted, `>=1.0.0` would open a block scalar instead of being a string.
  return (/^[\^~=\d]/.test(range) ? range : `"${range}"`) + lineBreak
}

/** Nearest pnpm-workspace.yaml at or above `startDir`, or null. */
function findPnpmWorkspaceFile(startDir: string): string | null {
  return (
    findUp(startDir, (dir) => {
      const candidate = join(dir, PNPM_WORKSPACE_FILE)
      return existsSync(candidate) ? candidate : undefined
    }) ?? null
  )
}

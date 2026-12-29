import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'
import { debugLog } from './debug-logger'
import { findUp } from './fs/find-up'
import { stripBom } from './fs/io'
import type { InstallPlaces } from './install-places'
import { loadYaml, PNPM_WORKSPACE_FILE } from './pnpm-catalogs'

/** package name → the version selectors its patches are pinned to (`16.3.5`, `^2.0.0`). */
type PatchSelectors = Map<string, string[]>

interface PnpmManifest {
  pnpm?: { patchedDependencies?: unknown } | null
}

/**
 * The version-pinned entries of pnpm's `patchedDependencies`.
 *
 * A patch keyed `next@16.3.5` applies to that version only. Bump `next` past it and the patch
 * matches nothing, which pnpm refuses to install (ERR_PNPM_UNUSED_PATCH) — and installing
 * without the patch would silently drop a fix someone wrote on purpose. So such a package is
 * never upgraded unattended, and the picker says so before a person selects it.
 *
 * Name-only keys (`next`) apply to every version and never block.
 */
export class PnpmPatches {
  private readonly byDir = new Map<string, PatchSelectors>()
  /** The `patchedDependencies` in each package.json that the scan has read. */
  private readonly inManifests = new Map<string, unknown>()

  constructor(private readonly places: InstallPlaces) {}

  /** The scan has read the package.json in `dir`, so it isn't read again. */
  scanned(dir: string, manifest: object): void {
    this.inManifests.set(dir, (manifest as PnpmManifest).pnpm?.patchedDependencies)
  }

  /** The version selectors `name`'s patches are pinned to, for the project in `startDir`. */
  pinsFor(startDir: string, name: string): string[] | undefined {
    // Where a project is installed takes a while to find out, and hardly any package has a patch.
    const isPinned = findUp(startDir, (dir) => this.selectorsIn(dir).has(name) || undefined)
    if (!isPinned) return undefined
    const pins = this.places
      .of(startDir)
      .filter(({ packageManager }) => packageManager.name === 'pnpm')
      .flatMap(({ dir }) => this.selectorsIn(dir).get(name) ?? [])
    return pins.length > 0 ? pins : undefined
  }

  private selectorsIn(dir: string): PatchSelectors {
    let selectors = this.byDir.get(dir)
    if (!selectors) {
      const inManifest = this.inManifests.has(dir)
        ? { patched: this.inManifests.get(dir) }
        : undefined
      selectors = loadPatchSelectors(dir, inManifest)
      this.byDir.set(dir, selectors)
    }
    return selectors
  }
}

/**
 * The patch key that upgrading `name` to `version` would orphan, or null when the upgrade is
 * safe: the package has no pinned patch, or one of them still covers the new version.
 */
export function findBlockingPatch(
  name: string,
  pins: readonly string[] | undefined,
  version: string
): string | null {
  if (!pins || pins.some((selector) => semver.satisfies(version, selector))) return null
  return `${name}@${pins[0]}`
}

/**
 * Read `patchedDependencies` from the project rooted at `rootDir`: its pnpm-workspace.yaml, and
 * the `pnpm` field of the package.json beside it (where pnpm < 10 keeps the setting), unless the
 * caller has what that says. A missing or broken file means no patches — it must never break an
 * upgrade.
 */
function loadPatchSelectors(rootDir: string, inManifest?: { patched: unknown }): PatchSelectors {
  const selectors: PatchSelectors = new Map()
  const add = (patched: unknown) => {
    if (!patched || typeof patched !== 'object' || Array.isArray(patched)) return
    for (const key of Object.keys(patched)) {
      // A leading `@` belongs to a scoped name; only a later one separates the selector.
      const at = key.lastIndexOf('@')
      if (at <= 0) continue
      const selector = key.slice(at + 1)
      if (semver.validRange(selector) === null) continue
      const name = key.slice(0, at)
      selectors.set(name, [...(selectors.get(name) ?? []), selector])
    }
  }
  const collect = (path: string, read: (raw: string) => unknown) => {
    try {
      add(read(readFileSync(path, 'utf8')))
    } catch (error) {
      debugLog.warn('PnpmPatches', `failed to read patchedDependencies from ${path}: ${error}`)
    }
  }

  const workspaceFile = join(rootDir, PNPM_WORKSPACE_FILE)
  if (existsSync(workspaceFile)) {
    collect(
      workspaceFile,
      (raw) =>
        (loadYaml().parse(raw) as { patchedDependencies?: unknown } | null)?.patchedDependencies
    )
  }
  const manifestPath = join(rootDir, 'package.json')
  if (inManifest) {
    add(inManifest.patched)
  } else if (existsSync(manifestPath)) {
    collect(
      manifestPath,
      (raw) => (JSON.parse(stripBom(raw)) as PnpmManifest).pnpm?.patchedDependencies
    )
  }
  return selectors
}

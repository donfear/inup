import { dirname, join, resolve } from 'node:path'
import semver from 'semver'
import { debugLog } from './debug-logger'
import { readOptionalText } from './fs/io'
import type { InstallPlaces } from './install-places'
import { PNPM_WORKSPACE_FILE, parseYaml } from './pnpm-catalogs'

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
  private readonly namesByDir = new Map<string, ReadonlySet<string>>()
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
    if (!this.namesFrom(startDir).has(name)) return undefined
    const pins = this.places
      .of(startDir)
      .filter(({ packageManager }) => packageManager.name === 'pnpm')
      .flatMap(({ dir }) => this.selectorsIn(dir).get(name) ?? [])
    return pins.length > 0 ? pins : undefined
  }

  /** The packages with a pinned patch in `dir` or in a folder above it. */
  private namesFrom(dir: string): ReadonlySet<string> {
    let names = this.namesByDir.get(dir)
    if (!names) {
      const own = this.selectorsIn(dir)
      const parent = dirname(resolve(dir))
      names = parent === dir ? new Set() : this.namesFrom(parent)
      if (own.size > 0) names = new Set([...own.keys(), ...names])
      this.namesByDir.set(dir, names)
    }
    return names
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
      const text = readOptionalText(path)
      if (text !== null) add(read(text))
    } catch (error) {
      debugLog.warn('PnpmPatches', `failed to read patchedDependencies from ${path}: ${error}`)
    }
  }

  collect(
    join(rootDir, PNPM_WORKSPACE_FILE),
    (raw) => (parseYaml(raw) as { patchedDependencies?: unknown } | null)?.patchedDependencies
  )
  if (inManifest) {
    add(inManifest.patched)
  } else {
    collect(
      join(rootDir, 'package.json'),
      (raw) => (JSON.parse(raw) as PnpmManifest).pnpm?.patchedDependencies
    )
  }
  return selectors
}

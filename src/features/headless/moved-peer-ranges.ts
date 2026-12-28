import { dirname, relative } from 'node:path'
import { collectDependenciesAsync, findAllPackageJsonFilesAsync } from '../../shared/fs'
import { PnpmCatalogs } from '../../shared/pnpm-catalogs'
import { singleLine } from '../../shared/terminal'
import type { PackageInfo, UpgradeOptions } from '../../shared/types'
import { upToFive } from './report'

/**
 * The warning for a pnpm catalog entry that one package installs and another has as a peer range:
 * --apply writes it for the first, and the second then supports fewer versions than before. null
 * when there is none.
 *
 * What the file says now decides, not what was chosen: --verify may have put an entry back, and a
 * failed install leaves it written. The whole workspace is read, because a run in one of its
 * packages writes the same file.
 */
export async function describeMovedPeerRanges(
  chosen: PackageInfo[],
  { cwd, excludePatterns, configExclude, scanDirs, maxDepth }: UpgradeOptions = {}
): Promise<string | null> {
  const entries = chosen.filter((pkg) => pkg.catalog)
  if (entries.length === 0) return null
  const root = dirname(entries[0].packageJsonPath)
  const catalogs = PnpmCatalogs.load(root)
  const moved = new Map<string, { change: string; packages: string[] }>()
  for (const { name, catalog, currentVersion } of entries) {
    const now = catalogs?.resolve(name, `catalog:${catalog}`)?.range ?? currentVersion
    if (now === currentVersion) continue
    moved.set(`${catalog}:${name}`, { change: `${name} ${currentVersion} → ${now}`, packages: [] })
  }
  if (moved.size === 0) return null

  const manifests = await findAllPackageJsonFilesAsync(
    root,
    // Unlike the config's, these patterns are paths from where inup runs.
    root === cwd ? excludePatterns : [],
    maxDepth,
    undefined,
    { scanDirs, configExclude }
  )
  const read = manifests.sort().map(async (path) => {
    const names = new Set<string>()
    const declared = await collectDependenciesAsync(path, names)
    const [name = relative(root, path).replaceAll('\\', '/')] = names
    return { name: singleLine(name), declared }
  })
  for (const { name, declared } of await Promise.all(read)) {
    for (const dependency of declared) {
      if (dependency.type !== 'peerDependencies') continue
      const entry = catalogs?.resolve(dependency.name, dependency.version)
      moved.get(`${entry?.catalog}:${dependency.name}`)?.packages.push(name)
    }
  }

  const shared = [...moved.values()].filter(({ packages }) => packages.length > 0)
  if (shared.length === 0) return null
  const what =
    shared.length === 1
      ? '1 pnpm catalog entry is also a peer range, which'
      : `${shared.length} pnpm catalog entries are also peer ranges, which`
  return [
    `Warning: ${what} moved with the upgrade:`,
    ...shared.map(({ change, packages }) => `   - ${change}, in ${upToFive(packages)}`),
    'To keep a peer range as it is, write it in that package.json instead of "catalog:".',
  ].join('\n')
}

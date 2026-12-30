import { dirname, relative } from 'node:path'
import * as semver from 'semver'
import { isPackageIgnored } from '../../shared/config'
import { configManager } from '../../shared/config/user-config'
import {
  applyReleaseAgeCooldown,
  type CooldownDecision,
  releaseAgeExemption,
  takeEarlyHint,
  versionsInCooldown,
} from '../../shared/cooldown'
import { debugLog } from '../../shared/debug-logger'
import {
  collectDependenciesAsync,
  type DeclaredDependency,
  findAllPackageJsonFilesAsync,
  findPackageJson,
  manifestReader,
  readPackageJson,
} from '../../shared/fs'
import { type FolderReader, sharedFolderReader } from '../../shared/fs/folders'
import type { Link } from '../../shared/fs/links'
import type { ControlTick } from '../../shared/http/hill-climb-controller'
import { InstallPlaces } from '../../shared/install-places'
import { listNames, MAX_LISTED } from '../../shared/list-names'
import { compareManifestPaths } from '../../shared/manifest-order'
import { type Offers, selectOffers } from '../../shared/offers'
import { PackageManagerDetector } from '../../shared/package-manager'
import { comparePackageNames } from '../../shared/package-names'
import { DEFAULT_CATALOG, isCatalogReference, PnpmCatalogs } from '../../shared/pnpm-catalogs'
import { PnpmPatches } from '../../shared/pnpm-patches'
import {
  type PackageVersionData,
  type RegistryAccessDenial,
  startPackageVersionFetch,
} from '../../shared/registry/npm-registry'
import { npmConfigIssues, useNpmConfigFrom } from '../../shared/registry/registry-config'
import { singleLine } from '../../shared/terminal'
import type {
  DependencyEntry,
  HeldUpgrade,
  NetworkProfile,
  NotOffered,
  OnPackageReadyCallback,
  PackageInfo,
  PackageLoadProgress,
  RegistryPackageResult,
  ReleaseAgeExcludeSetting,
  StreamOutdatedPackagesCallback,
  StreamOutdatedPackagesInitialPayload,
  UpgradeOptions,
} from '../../shared/types'
import {
  buildRangeCandidates,
  findRangeTargetVersion,
  isBreakingUpdate,
  isSimpleVersionSpecifier,
  isUncheckedRange,
  noteOn,
  parseCurrentVersion,
  toComparableVersion,
} from '../../shared/versions'
import { WorkspaceMembers } from '../../shared/workspace-members'
import { getPerformanceTracker } from '../debug'
import {
  dependenciesWere,
  type SkippedDependency,
  type UnreadableFolder,
  type UnreadableManifest,
  unreadableFiles,
  worthSaying,
} from './unchecked'

// Slow-connection heuristic: the hill-climb controller (HILL_CLIMB_TUNING:
// floor 3, ceil 24) settling at/below this limit in a down state, or a latency
// EWMA above this, reads as a slow link for the loading UI.
const SLOW_NETWORK_LIMIT_MAX = 6
const SLOW_NETWORK_EWMA_MS = 1000

const NOT_ONE_VERSION = 'not a single version, so inup leaves it as written'

/** Why a `catalog:` reference has no range. */
function whyUnresolved(catalogs: PnpmCatalogs | null, specifier: string): string {
  if (!catalogs) return 'there is no pnpm-workspace.yaml, the only place inup reads catalogs from'
  if (catalogs.unusable) return 'pnpm-workspace.yaml could not be read'
  const name = specifier.slice('catalog:'.length).trim() || DEFAULT_CATALOG
  return `no entry in the catalog "${name}" of pnpm-workspace.yaml`
}

interface PreparedDependencies {
  dependenciesByName: Map<string, DependencyEntry[]>
  uniquePackages: string[]
  /** `name` of every scanned package.json: the repo's own packages. */
  localPackageNames: Set<string>
  /** Those of `uniquePackages` that no registry is asked about. */
  unaskedPackages: string[]
  declaredVersions: Array<{ name: string; version: string }>
}

/** The lines of a warning's list: a few entries and a count, as there can be hundreds. */
function listSome(entries: string[]): string {
  const lines = entries.slice(0, MAX_LISTED).map((entry) => `   - ${entry}`)
  if (entries.length > MAX_LISTED) lines.push(`   … and ${entries.length - MAX_LISTED} more`)
  return lines.join('\n')
}

/** What a name that no registry was asked about has to say. */
const NOT_LOOKED_UP: PackageVersionData = { latestVersion: 'unknown', allVersions: [] }

// In the order of a package.json, which is also how much a change of each matters.
const DEPENDENCY_TYPES = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]

const compareText = (a: string, b: string) => Number(a > b) - Number(a < b)

/**
 * The order of the declarations of one package, in the picker and in every report: the lowest
 * version first. The scan finds them in the order the disk answers, which differs between runs.
 */
function compareDeclarations(a: DependencyEntry, b: DependencyEntry): number {
  // Only specifiers that parse are grouped.
  const [x, y] = [a, b].map((dep) => parseCurrentVersion(dep.version) as semver.SemVer)
  return (
    semver.compare(x, y) ||
    compareText(a.version, b.version) ||
    DEPENDENCY_TYPES.indexOf(a.type) - DEPENDENCY_TYPES.indexOf(b.type) ||
    compareText(a.catalog ?? '', b.catalog ?? '') ||
    compareManifestPaths(a.packageJsonPath, b.packageJsonPath)
  )
}

/** The fields a PackageInfo carries over from where the dependency is declared. */
function declarationFields(
  dep: DependencyEntry,
  patches: PnpmPatches
): Pick<
  PackageInfo,
  'type' | 'packageJsonPath' | 'patchPins' | 'catalog' | 'catalogEntries' | 'catalogReferencedBy'
> {
  return {
    type: dep.type,
    packageJsonPath: dep.packageJsonPath,
    patchPins: patches.pinsFor(dirname(dep.packageJsonPath), dep.name),
    catalog: dep.catalog,
    catalogEntries: dep.catalogEntries,
    catalogReferencedBy: dep.catalogReferencedBy,
  }
}

export class PackageDetector {
  private packageJsonPath: string | null = null
  private packageJson: Record<string, unknown> | null = null
  private cwd: string
  private excludePatterns: string[]
  private configExclude: UpgradeOptions['configExclude']
  private scanDirs: string[]
  private ignorePackages: string[]
  private onlyPackages: string[]
  private ignoreMajorPackages: string[]
  private maxDepth: number
  private minimumReleaseAge: number
  private minimumReleaseAgeExclude: string[]
  private minimumReleaseAgeSource: string
  private minimumReleaseAgeExcludeSetting: ReleaseAgeExcludeSetting
  private installReleaseAge: UpgradeOptions['installReleaseAge']

  /** Pinned parallelism (flag / the config file); undefined lets the controller adapt. */
  private readonly concurrency?: number
  private readonly networkProfile: NetworkProfile | null
  /** pnpm patches pinned to a version: read once per project, stamped on every declaration. */
  private readonly patches: PnpmPatches
  /** Where each project is installed. The whole run asks here, so every part of it hears the same. */
  readonly installPlaces: InstallPlaces
  /** The files the last scan could not read, sorted by path. */
  private unreadableManifests: UnreadableManifest[] = []
  /** The folders the last scan could not list, sorted by path. */
  private unreadableFolders: UnreadableFolder[] = []
  /** The declarations of the last scan that were not checked because of what they say. */
  private skipped: SkippedDependency[] = []
  /** Names the last scan left out because of the ignore list. */
  private ignoredNames: string[] = []
  /** Declarations of the last scan whose name was not looked up, though the registry might know it. */
  private withheld = new Set<DependencyEntry>()
  /** Latest control decision of the current run, for the slow-network hint. */
  private lastControlTick: ControlTick | null = null

  /** `quickStart` is for a run that shows nothing before it has every answer. */
  constructor(
    options?: UpgradeOptions,
    private readonly run: { quickStart?: boolean } = {}
  ) {
    this.cwd = options?.cwd || process.cwd()
    // Registry lookups for this run (fetches, the audit, changelogs, the native core download)
    // read the npm config of the scanned project, as its package manager would when run from there.
    useNpmConfigFrom(this.cwd, options?.packageManager)
    const packageManager = PackageManagerDetector.resolve(options, { quiet: true })
    this.installPlaces = new InstallPlaces(packageManager, {
      cwd: this.cwd,
      forAll: options?.packageManager !== undefined,
    })
    this.patches = new PnpmPatches(this.installPlaces)
    this.excludePatterns = options?.excludePatterns || []
    this.configExclude = options?.configExclude
    this.scanDirs = options?.scanDirs || []
    this.ignorePackages = options?.ignorePackages || []
    this.onlyPackages = options?.onlyPackages || []
    this.ignoreMajorPackages = options?.ignoreMajorPackages || []
    this.maxDepth = options?.maxDepth ?? 10
    this.concurrency = options?.concurrency
    this.networkProfile = configManager.getNetworkProfile()
    this.minimumReleaseAge = options?.minimumReleaseAge ?? 0
    this.minimumReleaseAgeExclude = options?.minimumReleaseAgeExclude ?? []
    this.minimumReleaseAgeSource = options?.minimumReleaseAgeSource ?? 'minimumReleaseAge'
    this.minimumReleaseAgeExcludeSetting = options?.minimumReleaseAgeExcludeSetting ?? {
      key: 'minimumReleaseAgeExclude',
      file: 'the inup config file',
      takesVersions: true,
    }
    this.installReleaseAge = options?.installReleaseAge
    this.packageJsonPath = findPackageJson(this.cwd)
    if (this.packageJsonPath) {
      this.packageJson = readPackageJson(this.packageJsonPath)
    }
  }

  public hasPackageJson(): boolean {
    return this.packageJsonPath !== null && this.packageJson !== null
  }

  public async streamOutdatedPackages(
    callback: StreamOutdatedPackagesCallback,
    signal?: AbortSignal
  ): Promise<PackageInfo[]> {
    signal?.throwIfAborted()
    const onEvent: StreamOutdatedPackagesCallback = (event) => {
      signal?.throwIfAborted()
      callback(event)
    }
    if (!this.packageJson) {
      throw new Error('No package.json found in current directory')
    }

    const t0 = Date.now()
    debugLog.info('PackageDetector', `Starting scan in ${this.cwd}`)

    const performanceTracker = getPerformanceTracker()
    const denials: RegistryAccessDenial[] = []
    // First declaration wins, filled in as the scan folds each manifest in.
    const currentVersions = new Map<string, string>()
    // Registry lookups start while the scan is still running, but a package is resolved only
    // once the scan has ended: until then another manifest may still declare it, and a failed
    // lookup can only be told apart from a private workspace package once every local name is
    // known. Results that arrive earlier wait here.
    const resultsDuringScan: RegistryPackageResult[] = []
    let onPackageReady: OnPackageReadyCallback = (result) => {
      resultsDuringScan.push(result)
    }
    const lookups = startPackageVersionFetch({
      signal,
      currentVersions,
      releaseAge:
        this.minimumReleaseAge > 0
          ? {
              minutes: this.minimumReleaseAge,
              isExempt: (name) =>
                releaseAgeExemption(name, this.minimumReleaseAgeExclude) === 'all',
            }
          : undefined,
      concurrency: this.concurrency,
      quickStart: this.run.quickStart,
      networkProfile: this.networkProfile,
      onNetworkProfile: (profile) => configManager.setNetworkProfile(profile),
      onControlTick: (tick) => {
        this.lastControlTick = tick
        performanceTracker.recordControlTick(tick)
      },
      onPackageTiming: (name, latencyMs) =>
        performanceTracker.recordPackageTiming({ name, latencyMs }),
      onAccessDenied: (denial) => denials.push(denial),
      onPackageReady: (result) => onPackageReady(result),
    })

    const prepared = await this.prepareDependencies(onEvent, currentVersions, (packageNames) =>
      lookups.add(packageNames)
    )
    const initialPayload: StreamOutdatedPackagesInitialPayload = {
      currentVersions,
      declaredVersions: prepared.declaredVersions,
      progress: this.createProgressSnapshot('resolving', { total: prepared.uniquePackages.length }),
    }

    onEvent({ type: 'initial', payload: initialPayload })

    const packageLookup = new Map<string, PackageInfo[]>()
    let resolved = 0
    let failed = 0

    const tFetch = Date.now()
    debugLog.info(
      'PackageDetector',
      `fetching version data via npm registry (${resultsDuringScan.length} resolved during the scan)`
    )

    const unasked = new Set(prepared.unaskedPackages)
    onPackageReady = ({ packageName, data }) => {
      // First-wins in the tracker; headless runs get the phase from here,
      // the interactive runner's own mark becomes a no-op duplicate.
      performanceTracker.mark('firstResult')
      // A workspace package referenced by range is often private and never published, so
      // the registry having nothing for it is expected, not a failed lookup.
      const lookupFailed =
        unasked.has(packageName) ||
        (data.latestVersion === 'unknown' && !prepared.localPackageNames.has(packageName))
      const packageInfo = this.resolvePackageGroup(
        packageName,
        prepared.dependenciesByName.get(packageName) ?? [],
        data,
        lookupFailed
      )
      packageLookup.set(packageName, packageInfo)
      resolved++

      if (lookupFailed) {
        failed++
        performanceTracker.recordFailedPackage(packageName)
      }
      performanceTracker.recordCounts({ resolved, failed })

      onEvent({
        type: 'package',
        payload: {
          packageName,
          packageInfo,
          progress: this.createProgressSnapshot('resolving', {
            total: prepared.uniquePackages.length,
            resolved,
            failed,
          }),
        },
      })
    }
    for (const result of resultsDuringScan.splice(0)) onPackageReady(result)
    for (const packageName of unasked) onPackageReady({ packageName, data: NOT_LOOKED_UP })
    await lookups.finish()

    debugLog.perf(
      'PackageDetector',
      `registry fetch (${resolved}/${prepared.uniquePackages.length} resolved)`,
      tFetch
    )
    performanceTracker.recordPhaseDuration('registryFetch', Date.now() - tFetch)
    this.warnRefusedRegistries(denials, onEvent)
    for (const issue of npmConfigIssues()) {
      onEvent({ type: 'warning', payload: { message: `Warning: npm config: ${issue}` } })
    }

    const finalPackages = prepared.uniquePackages.flatMap(
      (packageName) => packageLookup.get(packageName) ?? []
    )
    const progress = this.createProgressSnapshot('done', {
      total: prepared.uniquePackages.length,
      resolved,
      failed,
    })

    debugLog.perf(
      'PackageDetector',
      `total scan complete (${finalPackages.filter((p) => p.isOutdated).length} outdated of ${finalPackages.length} deps)`,
      t0
    )

    onEvent({
      type: 'complete',
      payload: {
        packages: finalPackages,
        progress,
      },
    })

    return finalPackages
  }

  private async prepareDependencies(
    onEvent: StreamOutdatedPackagesCallback,
    currentVersions: Map<string, string>,
    onNewPackages: (packageNames: string[]) => void
  ): Promise<PreparedDependencies> {
    const performanceTracker = getPerformanceTracker()

    onEvent({
      type: 'status',
      payload: { progress: this.createProgressSnapshot('discovering') },
    })
    const dependenciesByName = new Map<string, DependencyEntry[]>()
    const localPackageNames = new Set<string>()
    let rawDependencyCount = 0
    let ignoredCount = 0
    const seenWorkspaceRefs = new Set<string>()
    const seenIgnored = new Set<string>()
    // Both the members and the scan want every member's package.json.
    const readManifest = manifestReader()
    // And both walk the folders, which in a big project costs more than all the rest.
    const readFolder = sharedFolderReader()
    const members = new WorkspaceMembers(this.installPlaces, this.cwd, readManifest, readFolder)
    // Read beside the scan: no name goes out before the members of the workspace are known.
    const membersHere = members.load(this.cwd, Boolean(this.packageJson?.workspaces))
    membersHere.catch(() => undefined)
    this.withheld = new Set()
    const askedNames = new Set<string>()
    // Packages grouped for the first time since the last batch handed to the registry.
    const newPackages: string[] = []

    // pnpm catalogs: `"react": "catalog:"` gets its real range from
    // pnpm-workspace.yaml. Each catalog entry becomes ONE upgradable dependency
    // sourced from that file, no matter how many workspace packages reference it.
    const catalogs = PnpmCatalogs.load(this.cwd)
    // Entries here always carry catalogReferencedBy (set on first-seen below),
    // so require it in the value type — that lets re-references push onto the
    // array without an optional-fallback branch.
    const seenCatalogEntries = new Map<
      string,
      DependencyEntry & { catalogReferencedBy: string[]; typeFrom: string }
    >()

    // Kept by the object: where a catalog entry is declared can still change while the scan goes on.
    const leftOut: Array<{ dep: DependencyEntry; reason: string }> = []
    // What the run is limited to and what it ignores is nothing that it missed.
    const isAskedFor = (name: string) =>
      (this.onlyPackages.length === 0 || isPackageIgnored(name, this.onlyPackages)) &&
      !isPackageIgnored(name, this.ignorePackages)
    let brokenCatalogs: UnreadableManifest | undefined

    const addDependency = (rawDep: DeclaredDependency): void => {
      let dep: DependencyEntry = {
        name: rawDep.name,
        version: rawDep.version,
        type: rawDep.type as DependencyEntry['type'],
        packageJsonPath: rawDep.packageJsonPath,
      }

      if (isCatalogReference(rawDep.version)) {
        // A catalog ref resolves its range from pnpm-workspace.yaml. If that
        // file was absent (catalogs === null), can't be used, or the entry is
        // missing, there is no range to check, and the run says so.
        const resolution = catalogs?.resolve(rawDep.name, rawDep.version)
        if (!catalogs || !resolution) {
          if (!isAskedFor(rawDep.name)) return
          leftOut.push({ dep, reason: whyUnresolved(catalogs, rawDep.version) })
          if (catalogs?.unusable) {
            brokenCatalogs = { packageJsonPath: catalogs.path, reason: catalogs.unusable }
          }
          return
        }
        const catalogKey = `${resolution.catalog}:${rawDep.name}`
        const existing = seenCatalogEntries.get(catalogKey)
        if (existing) {
          // Same catalog entry, another referencing package: remember who uses
          // it (for the info modal's Used-by tab) but keep the single entry.
          if (!existing.catalogReferencedBy.includes(rawDep.packageJsonPath)) {
            existing.catalogReferencedBy.push(rawDep.packageJsonPath)
          }
          // --apply never writes a peer range. An entry that is also installed somewhere is not
          // one: its kind is that of the first package, by place, that installs it.
          if (
            rawDep.type !== 'peerDependencies' &&
            (existing.type === 'peerDependencies' ||
              compareManifestPaths(rawDep.packageJsonPath, existing.typeFrom) < 0)
          ) {
            existing.type = rawDep.type as DependencyEntry['type']
            existing.typeFrom = rawDep.packageJsonPath
          }
          return
        }
        const catalogEntry = {
          name: rawDep.name,
          version: resolution.range,
          type: rawDep.type as DependencyEntry['type'],
          typeFrom: rawDep.packageJsonPath,
          packageJsonPath: catalogs.path,
          catalog: resolution.catalog,
          catalogEntries: catalogs.entriesOf(resolution.catalog),
          catalogReferencedBy: [rawDep.packageJsonPath],
        }
        seenCatalogEntries.set(catalogKey, catalogEntry)
        dep = catalogEntry
      }

      // Allow-list, not block-list: anything but one plain version (workspace/git/npm:/patch:
      // refs, paths, compound or partial ranges, tags) is left as written and never looked
      // up. An `npm:` alias in particular must never be fetched under its alias name — that
      // packument is a different (or nonexistent) package.
      if (!isSimpleVersionSpecifier(dep.version)) {
        const key = `${dep.name}@${dep.version}`
        if (!seenWorkspaceRefs.has(key)) {
          seenWorkspaceRefs.add(key)
          debugLog.info('PackageDetector', `skipping unsupported specifier: ${key}`)
        }
        // A range on a member that is linked is taken from its folder, like a plain version. One
        // whose name is kept from the registry was not checked either.
        if (
          isUncheckedRange(dep.version) &&
          isAskedFor(dep.name) &&
          members.use(dep.packageJsonPath, dep.name, dep.version, dep.type) !== 'linked'
        ) {
          leftOut.push({ dep, reason: NOT_ONE_VERSION })
        }
        return
      }

      // `inup react eslint-*`: the same matcher as --ignore, inverted. Filtered before the name is
      // grouped, so the registry never fetches what the run leaves out.
      if (this.onlyPackages.length > 0 && !isPackageIgnored(dep.name, this.onlyPackages)) {
        return
      }

      if (this.ignorePackages.length > 0 && isPackageIgnored(dep.name, this.ignorePackages)) {
        ignoredCount++
        if (!seenIgnored.has(dep.name)) {
          seenIgnored.add(dep.name)
          debugLog.info('PackageDetector', `ignoring package: ${dep.name}`)
        }
        return
      }

      // The package manager takes a linked member from its folder: there is nothing to look up.
      const use = members.use(dep.packageJsonPath, dep.name, dep.version, dep.type)
      if (use === 'linked') return

      const group = dependenciesByName.get(dep.name)
      if (group) group.push(dep)
      else {
        dependenciesByName.set(dep.name, [dep])
        currentVersions.set(dep.name, dep.version)
      }
      if (use === 'withheld') this.withheld.add(dep)
      else if (!askedNames.has(dep.name)) {
        askedNames.add(dep.name)
        newPackages.push(dep.name)
      }
    }

    // Each manifest is read the moment the scan finds it, and its packages go to the registry
    // right away. Manifests are folded in the order they were found, which the disk decides:
    // whatever keeps that order is sorted once the last one is in.
    let folded = Promise.resolve()
    const unreadable: UnreadableManifest[] = []
    const onPackageJson = (packageJsonPath: string) => {
      let declaresMembers = false
      const read = collectDependenciesAsync(
        packageJsonPath,
        localPackageNames,
        (reason) => unreadable.push({ packageJsonPath, reason }),
        (manifest) => {
          declaresMembers = Boolean(manifest.workspaces)
          this.patches.scanned(dirname(packageJsonPath), manifest)
        },
        readManifest
      )
      folded = folded.then(async () => {
        const deps = await read
        await membersHere
        await members.load(dirname(packageJsonPath), declaresMembers)
        rawDependencyCount += deps.length
        for (const dep of deps) addDependency(dep)
        if (newPackages.length > 0) onNewPackages(newPackages.splice(0).sort(comparePackageNames))
      })
      // Both are awaited later, in scan order, or never if the scan fails: a read that fails
      // before its turn must not surface as an unhandled rejection in the meantime.
      read.catch(() => undefined)
      folded.catch(() => undefined)
    }

    const tScan = Date.now()
    const allPackageJsonFiles = await this.findPackageJsonFilesWithTimeout(
      30000,
      onEvent,
      onPackageJson,
      readFolder
    )
    debugLog.perf('PackageDetector', `file scan (${allPackageJsonFiles.length} files)`, tScan, {
      files: allPackageJsonFiles,
    })
    performanceTracker.recordPhaseDuration('discovery', Date.now() - tScan)
    performanceTracker.recordCounts({ packageJsonFiles: allPackageJsonFiles.length })
    onEvent({
      type: 'status',
      payload: {
        progress: this.createProgressSnapshot('collecting', {
          packageJsonFiles: allPackageJsonFiles.length,
        }),
      },
    })
    // Most manifests were folded in during the scan; this waits for the last reads.
    const tDeps = Date.now()
    await folded
    debugLog.perf(
      'PackageDetector',
      `dependency collection (${rawDependencyCount} raw deps)`,
      tDeps
    )
    performanceTracker.recordPhaseDuration('depCollection', Date.now() - tDeps)
    for (const entry of seenCatalogEntries.values()) {
      entry.catalogReferencedBy.sort(compareManifestPaths)
    }
    for (const group of dependenciesByName.values()) group.sort(compareDeclarations)
    if (brokenCatalogs) unreadable.push(brokenCatalogs)
    this.unreadableManifests = unreadable.sort((a, b) =>
      compareManifestPaths(a.packageJsonPath, b.packageJsonPath)
    )
    this.warnUnreadableManifests(onEvent)
    this.skipped = leftOut
      .map(({ dep: { name, version, type, packageJsonPath, catalog }, reason }) => {
        const where = { packageJsonPath, ...(catalog ? { catalog } : {}) }
        return { name, current: version, type, ...where, reason }
      })
      .sort(
        (a, b) =>
          comparePackageNames(a.name, b.name) ||
          compareText(a.current, b.current) ||
          DEPENDENCY_TYPES.indexOf(a.type) - DEPENDENCY_TYPES.indexOf(b.type) ||
          compareManifestPaths(a.packageJsonPath, b.packageJsonPath)
      )
    this.warnSkippedDependencies(onEvent)
    this.warnWorkspaceMembers(members, onEvent)
    this.ignoredNames = [...seenIgnored].sort(comparePackageNames)
    const declared = [...dependenciesByName.keys(), ...this.skipped.map(({ name }) => name)]
    this.warnUnmatchedFilters(declared, seenIgnored, members.linked, onEvent)
    performanceTracker.recordCounts({ rawDependencies: rawDependencyCount })

    onEvent({
      type: 'status',
      payload: {
        progress: this.createProgressSnapshot('resolving', {
          packageJsonFiles: allPackageJsonFiles.length,
        }),
      },
    })
    const tFilter = Date.now()
    const uniquePackages = Array.from(dependenciesByName.keys()).sort(comparePackageNames)

    debugLog.info(
      'PackageDetector',
      `${uniquePackages.length} unique packages to check, ${ignoredCount} ignored`
    )
    performanceTracker.recordPhaseDuration('filter', Date.now() - tFilter)
    performanceTracker.recordCounts({
      uniquePackages: uniquePackages.length,
      ignoredPackages: ignoredCount,
      workspaceRefsSkipped: seenWorkspaceRefs.size,
    })

    const declaredVersions: Array<{ name: string; version: string }> = []
    for (const name of uniquePackages) {
      const group = dependenciesByName.get(name) as DependencyEntry[]
      const known = group.filter((dep) => !this.withheld.has(dep))
      for (const version of new Set(known.map((dep) => dep.version))) {
        declaredVersions.push({ name, version })
      }
    }

    return {
      dependenciesByName,
      uniquePackages,
      localPackageNames,
      declaredVersions,
      unaskedPackages: uniquePackages.filter((name) => !askedNames.has(name)),
    }
  }

  private resolvePackageGroup(
    packageName: string,
    dependencies: DependencyEntry[],
    packageData: PackageVersionData | undefined,
    lookupFailed: boolean
  ): PackageInfo[] {
    this.recordCooldownSupport(packageData)
    if (!packageData || packageData.latestVersion === 'unknown') {
      debugLog.warn('PackageDetector', `no data returned for ${packageName} — marking unavailable`)
      // A failed lookup is flagged so reports can tell "could not check" apart from "up to
      // date": both carry isOutdated false, and only this one means nothing is known.
      return dependencies.map((dep) => {
        if (this.withheld.has(dep)) return this.createWithheldPackageInfo(dep)
        return lookupFailed
          ? { ...this.createFailedPackageInfo(dep), lookupFailed: true }
          : { ...this.createFailedPackageInfo(dep), unpublished: true }
      })
    }
    const { latestVersion } = packageData

    // Registry metadata and the ignore-major policy are shared by the whole
    // group, so the outcome depends only on the specifier: compute it once per
    // distinct specifier and re-stamp each declaration's own source fields.
    const resolvedBySpecifier = new Map<string, PackageInfo>()

    return dependencies.map((dep) => {
      if (this.withheld.has(dep)) return this.createWithheldPackageInfo(dep)
      const cached = resolvedBySpecifier.get(dep.version)
      if (cached) {
        return { ...cached, ...declarationFields(dep, this.patches) }
      }
      try {
        // Only simple specifiers reach this point, and every one of them parses.
        const installed = parseCurrentVersion(dep.version) as semver.SemVer
        const currentIsPrerelease = installed.prerelease.length > 0

        // From here on the registry has nothing else: not what is above its latest
        // tag, deprecated, or on another prerelease channel.
        const offers = selectOffers(packageData, installed, dep.version)
        const notOffered = offers.notOffered.length > 0 ? offers.notOffered : undefined

        // A stable install never upgrades onto the prerelease channel.
        // latestVersion is a prerelease only for prerelease-only packages
        // (zero stable publishes) — report those unavailable, and which
        // prerelease there is.
        if (!currentIsPrerelease && semver.prerelease(latestVersion) !== null) {
          return { ...this.createFailedPackageInfo(dep), notOffered }
        }

        // Versions still inside the release-age window are never offered, on
        // either channel, and the pools below are the gated ones.
        const {
          data: gated,
          held,
          heldUpgrades,
          heldMajors,
          installed: installedInCooldown,
        } = this.applyReleaseAgePolicy(dep, offers.data, installed)
        const gatedStable = gated.allVersions
        const gatedPrereleases = gated.prereleaseVersions

        // Prerelease installs also see the prereleases of their own
        // major.minor.patch tuple (npm range semantics: ^1.0.0-beta.2 satisfies
        // 1.0.0-rc.3).
        const candidateVersions = buildRangeCandidates(installed, gatedStable, gatedPrereleases)
        const rangeTargetVersion = findRangeTargetVersion(
          dep.version,
          candidateVersions,
          this.ignoresMajor(dep.name)
        )
        // For a prerelease "latest" is the newest stable version, once that is
        // newer, until then the prerelease the tag is on, and else the newest
        // of its own channel.
        const { latestVersion: effectiveLatest, taggedPrerelease } = gated
        const skipped = [...(taggedPrerelease ? [taggedPrerelease] : []), ...offers.deprecated]

        const installedClean = installed.version
        // Nothing that semver can't read is left in the pools.
        const rangeClean = rangeTargetVersion && toComparableVersion(rangeTargetVersion)
        const latestClean = toComparableVersion(effectiveLatest) as string

        const hasRangeUpdate = rangeClean !== null && rangeClean !== installedClean
        // The latest column shows anything the range bump cannot reach: a new
        // major, a new 0.y minor past ^0.y.z, a new minor past ~x.y.z. gt() keeps
        // the interactive UI consistent with `--target latest`.
        let hasMajorUpdate = semver.gt(latestClean, rangeClean ?? installedClean)

        // the config file ignoreMajor: breaking updates for matched packages are never
        // offered — a new major, or below 1.0.0 a new 0.y minor (0.0.z: a new
        // patch). A package whose only update is breaking counts as up to date;
        // in-range updates still surface normally, and so does a non-breaking
        // latest the range doesn't reach (a new minor past ~x.y.z).
        let majorIgnored = false
        if (
          hasMajorUpdate &&
          this.ignoresMajor(dep.name) &&
          isBreakingUpdate(installed, latestClean)
        ) {
          majorIgnored = true
          hasMajorUpdate = false
        }

        const isOutdated = hasRangeUpdate || hasMajorUpdate

        if (isOutdated) {
          debugLog.info(
            'PackageDetector',
            `outdated: ${dep.name} ${dep.version} → range:${rangeTargetVersion ?? '-'} latest:${effectiveLatest}`
          )
        }

        // Every part of a report asks for this list, for every declaration: built when the first
        // one does, and the same for all of them.
        let newer: NotOffered[] | undefined
        const info: PackageInfo = {
          name: dep.name,
          currentVersion: dep.version,
          rangeVersion: rangeTargetVersion || dep.version,
          latestVersion: effectiveLatest,
          ...declarationFields(dep, this.patches),
          isOutdated,
          hasRangeUpdate,
          hasMajorUpdate,
          majorIgnored,
          // With the deprecated ones: a major version can begin with one, and its
          // release notes say what breaks.
          allVersions: [...skipped, ...candidateVersions],
          skippedVersions: skipped,
          deprecated: noteOn(packageData, 'deprecations', effectiveLatest),
          enginesNode: noteOn(packageData, 'engines', effectiveLatest),
          notOffered,
          newerVersions: () => {
            newer ??= this.withPolicies(dep.name, installed, offers)
            return newer
          },
          heldByCooldown: held,
          heldUpgrades,
          heldMajors,
          installedInCooldown: isOutdated ? undefined : installedInCooldown,
        }
        resolvedBySpecifier.set(dep.version, info)
        return info
      } catch (error) {
        debugLog.error('PackageDetector', `error processing ${dep.name}`, error)
        return this.createFailedPackageInfo(dep)
      }
    })
  }

  /** Whether the config file's `ignoreMajor` names the package. */
  private ignoresMajor(name: string): boolean {
    return this.ignoreMajorPackages.length > 0 && isPackageIgnored(name, this.ignoreMajorPackages)
  }

  /**
   * Which versions `ignoreMajor` rules out, be they on offer or held by the cooldown. Asked about
   * the name once, not for each of a thousand versions.
   */
  private ignoredMajors(name: string, installed: semver.SemVer): (version: string) => boolean {
    return this.ignoresMajor(name) ? (version) => isBreakingUpdate(installed, version) : () => false
  }

  /** The newer versions, with a mark on those that the cooldown or `ignoreMajor` would hold back. */
  private withPolicies(
    name: string,
    installed: semver.SemVer,
    { data, newerVersions }: Offers
  ): NotOffered[] {
    const versions = newerVersions()
    const exemption = releaseAgeExemption(name, this.minimumReleaseAgeExclude)
    const held =
      exemption === 'all'
        ? new Set()
        : versionsInCooldown(
            versions.map(({ version }) => version),
            data.publishTimes,
            { minimumReleaseAgeMinutes: this.minimumReleaseAge, exemptRanges: exemption }
          )
    const isIgnored = this.ignoredMajors(name, installed)
    return versions.map((one) => ({
      ...one,
      ...(held.has(one.version) ? { inCooldown: true } : {}),
      ...(isIgnored(one.version) ? { majorIgnored: true } : {}),
    }))
  }

  /**
   * Enforce the release-age cooldown (`minimumReleaseAge`, minutes): versions published more
   * recently than the window are treated as if they don't exist yet, so neither the TUI nor
   * --apply can pick them. Freshly published versions are the most likely to be a compromised
   * release nobody has caught yet.
   *
   * If EVERY version is too young (brand-new package), the installed version becomes the
   * effective latest — the package simply reports "nothing to upgrade to (yet)".
   */
  private applyReleaseAgePolicy(
    dep: DependencyEntry,
    packageData: PackageVersionData,
    installed: semver.SemVer
  ): Omit<CooldownDecision, 'heldUpgrades' | 'withheldTotal'> & { heldUpgrades?: HeldUpgrade[] } {
    if (this.minimumReleaseAge <= 0) return { data: packageData }
    const exemption = releaseAgeExemption(dep.name, this.minimumReleaseAgeExclude)
    if (exemption === 'all') return { data: packageData }

    const { withheldTotal, ...decision } = applyReleaseAgeCooldown(packageData, {
      minimumReleaseAgeMinutes: this.minimumReleaseAge,
      installed,
      specifier: dep.version,
      exemptRanges: exemption,
      neverOffered: this.ignoredMajors(dep.name, installed),
    })
    if (withheldTotal === 0) return { data: decision.data }

    // One line per (package, specifier), because `resolvePackageGroup` evaluates the policy
    // once per distinct specifier and re-stamps the rest: a monorepo declaring the same
    // dependency in five manifests describes one gate, not five.
    debugLog.info(
      'PackageDetector',
      `release-age gate: ${withheldTotal} version(s) of ${dep.name} younger than ${this.minimumReleaseAge}min withheld (effective latest: ${decision.data.latestVersion})`
    )

    return {
      ...decision,
      heldUpgrades: decision.heldUpgrades?.map((upgrade) => ({
        ...upgrade,
        takeEarly: takeEarlyHint(
          dep.name,
          upgrade,
          this.minimumReleaseAgeExcludeSetting,
          this.installReleaseAge
        ),
      })),
    }
  }

  /** Cooldown support probe: packages whose data arrived, and whether any carried `time`. */
  private cooldownPackagesResolved = 0
  private cooldownPublishTimesSeen = false

  /**
   * Note whether this packument actually carried publish times, so a cooldown that could
   * not act is never mistaken for a cooldown that found nothing to hold. One that needed none
   * counts too: it is from a registry that has them (see `getPackageDataForReleaseAge`).
   *
   * The policy deliberately fails open on missing `time` data, which means a registry that
   * doesn't expose it produces an empty held list — identical to "every version is old
   * enough". That is the one reading a supply-chain control must never invite, so the
   * distinction is tracked here and reported by the callers.
   */
  private recordCooldownSupport(packageData: PackageVersionData | undefined): void {
    if (this.minimumReleaseAge <= 0) return
    if (!packageData || packageData.latestVersion === 'unknown') return
    this.cooldownPackagesResolved++
    if (packageData.publishTimes !== undefined || packageData.publishTimesNotNeeded) {
      this.cooldownPublishTimesSeen = true
    }
  }

  /** The files this run could not read: nothing they declare was checked. */
  public getUnreadableManifests(): UnreadableManifest[] {
    return this.unreadableManifests
  }

  /** The folders this run could not list: what is in them was not found. */
  public getUnreadableFolders(): UnreadableFolder[] {
    return this.unreadableFolders
  }

  /** The declarations this run did not check, because of what they say. */
  public getSkippedDependencies(): SkippedDependency[] {
    return this.skipped
  }

  /** The declared packages the ignore list left out: nothing about them was looked up. */
  public getIgnoredPackages(): string[] {
    return this.ignoredNames
  }

  /**
   * What the release-age cooldown was able to do this run, or null when it was disabled.
   * `publishTimesAvailable: false` means the registry never returned a `time` field, so the
   * cooldown was inert regardless of the configured window.
   */
  public getCooldownDiagnostics(): {
    minimumReleaseAge: number
    source: string
    publishTimesAvailable: boolean
  } | null {
    if (this.minimumReleaseAge <= 0) return null
    return {
      minimumReleaseAge: this.minimumReleaseAge,
      source: this.minimumReleaseAgeSource,
      // No packages resolved at all (empty project, total fetch failure) is not evidence
      // the registry lacks publish times, so it is not reported as unsupported.
      publishTimesAvailable: this.cooldownPackagesResolved === 0 || this.cooldownPublishTimesSeen,
    }
  }

  private createFailedPackageInfo(dep: DependencyEntry): PackageInfo {
    return {
      name: dep.name,
      currentVersion: dep.version,
      rangeVersion: 'unknown',
      latestVersion: 'unknown',
      ...declarationFields(dep, this.patches),
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
    }
  }

  /**
   * A dependency whose name is kept from the registry: not checked. The name stands for the
   * project's own package here, so what the registry says about it for another file is not about
   * this one.
   */
  private createWithheldPackageInfo(dep: DependencyEntry): PackageInfo {
    return { ...this.createFailedPackageInfo(dep), lookupFailed: true, unpublished: true }
  }

  private createProgressSnapshot(
    phase: PackageLoadProgress['phase'],
    {
      total = 0,
      resolved = 0,
      failed = 0,
      packageJsonFiles,
      scanningDir,
    }: Partial<
      Pick<
        PackageLoadProgress,
        'total' | 'resolved' | 'failed' | 'packageJsonFiles' | 'scanningDir'
      >
    > = {}
  ): PackageLoadProgress {
    return {
      phase,
      resolved,
      total,
      failed,
      isLoading: phase !== 'done',
      slowNetwork: this.isSlowNetwork(),
      packageJsonFiles,
      scanningDir,
    }
  }

  /** A settled-low limit or high latency EWMA reads as a slow connection. */
  private isSlowNetwork(): boolean {
    const tick = this.lastControlTick
    if (!tick) return false
    const settledLow =
      (tick.state === 'hold' || tick.state === 'climb-down') && tick.limit <= SLOW_NETWORK_LIMIT_MAX
    return settledLow || tick.ewmaMs > SLOW_NETWORK_EWMA_MS
  }

  private async findPackageJsonFilesWithTimeout(
    timeoutMs: number,
    onEvent: StreamOutdatedPackagesCallback,
    onPackageJson: (packageJsonPath: string) => void,
    readFolder: FolderReader
  ): Promise<string[]> {
    const skippedPackageDirs = new Set<string>()
    const linksOutside: string[] = []
    const links: Link[] = []
    const unreadableFolders: UnreadableFolder[] = []
    try {
      let timeoutId: NodeJS.Timeout | undefined

      try {
        const files = await Promise.race([
          findAllPackageJsonFilesAsync(
            this.cwd,
            this.excludePatterns,
            this.maxDepth,
            (currentDir: string, foundCount: number) => {
              onEvent({
                type: 'status',
                payload: {
                  progress: this.createProgressSnapshot('discovering', {
                    packageJsonFiles: foundCount,
                    scanningDir: currentDir,
                  }),
                },
              })
            },
            {
              scanDirs: this.scanDirs,
              configExclude: this.configExclude,
              onSkippedPackageDir: (relativePath) => skippedPackageDirs.add(relativePath),
              onLinkOutside: (relativePath) => linksOutside.push(relativePath),
              onLink: (link) => links.push(link),
              onUnreadableDir: (path, reason) => unreadableFolders.push({ path, reason }),
              onPackageJson,
              readFolder,
            }
          ),
          new Promise<string[]>((_, reject) => {
            timeoutId = setTimeout(() => {
              reject(new Error(`Scan timed out after ${timeoutMs}ms`))
            }, timeoutMs)
            timeoutId.unref?.()
          }),
        ])
        this.installPlaces.knowLinks(links)
        this.warnSkippedPackageDirs(skippedPackageDirs, onEvent)
        this.warnLinksOutside(linksOutside, onEvent)
        this.unreadableFolders = unreadableFolders.sort((a, b) => compareText(a.path, b.path))
        this.warnUnreadableFolders(onEvent)
        return files
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId)
        }
      }
    } catch (err) {
      throw new Error(
        `Failed to scan for package.json files: ${err}. Try using --exclude patterns to skip problematic directories.`
      )
    }
  }

  /**
   * Warn (once per directory, after the scan) about package.json-bearing directories that the
   * default skip list pruned, so the user can re-include them via the config file's `scanDirs`.
   * Emitted after scanning so it does not corrupt the progress spinner output.
   */
  private warnSkippedPackageDirs(
    skippedPackageDirs: Set<string>,
    onEvent: StreamOutdatedPackagesCallback
  ): void {
    if (skippedPackageDirs.size === 0) {
      return
    }
    const list = Array.from(skippedPackageDirs).sort()
    onEvent({
      type: 'warning',
      payload: {
        message:
          `⚠️  Skipped ${list.length} package.json-bearing director${
            list.length === 1 ? 'y' : 'ies'
          } matching the default ignore list:\n` +
          listSome(list) +
          `\n   Add the directory name(s) to "scanDirs" in the config file to include them.`,
      },
    })
  }

  /** Names the links the scan did not follow, or a linked project would just be missing. */
  private warnLinksOutside(links: string[], onEvent: StreamOutdatedPackagesCallback): void {
    if (links.length === 0) return
    onEvent({
      type: 'warning',
      payload: {
        message: `⚠️  Not checked, because the link leads out of ${this.cwd}: ${listNames(links)}`,
      },
    })
  }

  /** A path as the warnings name it: from the folder inup runs in. */
  private shown(path: string): string {
    return relative(this.cwd, path).replaceAll('\\', '/') || '.'
  }

  /**
   * Says what was left out, or it would look like something that is up to date. One line for each
   * reason: there can be hundreds of declarations.
   */
  private warnSkippedDependencies(onEvent: StreamOutdatedPackagesCallback): void {
    const said = worthSaying(this.skipped)
    if (said.length === 0) return
    const lines = [...new Set(said.map(({ reason }) => reason))].map((why) => {
      const named = said.flatMap(({ name, current, reason }) =>
        reason === why ? `${name} ${current}` : []
      )
      const all = named.length > MAX_LISTED ? ', --json lists all' : ''
      return singleLine(`${why}: ${listNames(named)}${all}`)
    })
    onEvent({
      type: 'warning',
      payload: {
        message: `⚠️  ${dependenciesWere(said.length)} not checked for updates:\n${listSome(lines)}`,
      },
    })
  }

  private warnUnreadableFolders(onEvent: StreamOutdatedPackagesCallback): void {
    if (this.unreadableFolders.length === 0) return
    const list = this.unreadableFolders.map(
      ({ path, reason }) => `${singleLine(this.shown(path))}: ${reason}`
    )
    onEvent({
      type: 'warning',
      payload: {
        message: `⚠️  ${list.length} folder(s) could not be opened, so packages in them were not checked:\n${listSome(list)}`,
      },
    })
  }

  /**
   * Names every file that could not be read. Its dependencies are not checked,
   * and without this a stray comma would look exactly like a package with nothing to update.
   */
  private warnUnreadableManifests(onEvent: StreamOutdatedPackagesCallback): void {
    if (this.unreadableManifests.length === 0) return
    const list = this.unreadableManifests.map(
      ({ packageJsonPath, reason }) => `${this.shown(packageJsonPath)}: ${reason}`
    )
    onEvent({
      type: 'warning',
      payload: {
        message: `⚠️  ${list.length} ${unreadableFiles(this.unreadableManifests)} could not be read, so their dependencies were not checked:\n${listSome(list)}`,
      },
    })
  }

  /**
   * Says where a dependency has the name of a package of the workspace and is not that package: it
   * comes from the registry, or could not be looked up.
   */
  private warnWorkspaceMembers(
    members: WorkspaceMembers,
    onEvent: StreamOutdatedPackagesCallback
  ): void {
    const warn = (head: string, lines: string[]) => {
      if (lines.length === 0) return
      const message = `⚠️  ${lines.length} ${head}:\n${listSome(lines)}`
      onEvent({ type: 'warning', payload: { message } })
    }
    warn('dependency(ies) on a package of this workspace were not looked up', members.notLookedUp)
    warn(
      'dependency(ies) come from the registry, not from the workspace package of that name',
      members.fromRegistry
    )
  }

  /**
   * Names each package filter that leaves nothing to check, so a typo (`inup recat`) or a
   * package the ignore list skips never reads as "everything is up to date".
   */
  private warnUnmatchedFilters(
    declared: string[],
    ignored: Set<string>,
    linked: Set<string>,
    onEvent: StreamOutdatedPackagesCallback
  ): void {
    const matchesAny = (pattern: string, names: Iterable<string>) =>
      [...names].some((name) => isPackageIgnored(name, [pattern]))
    const unmatched = this.onlyPackages.filter((pattern) => !matchesAny(pattern, declared))
    const skipped = unmatched.filter((pattern) => matchesAny(pattern, ignored))
    const local = unmatched.filter((pattern) => matchesAny(pattern, linked))
    const missing = unmatched.filter(
      (pattern) => !skipped.includes(pattern) && !local.includes(pattern)
    )

    const warn = (message: string) => onEvent({ type: 'warning', payload: { message } })
    if (skipped.length > 0) {
      warn(`Warning: your ignore list (--ignore or the config file) skips ${skipped.join(', ')}`)
    }
    if (local.length > 0) {
      warn(
        `Warning: ${local.join(', ')} is a package of this workspace and linked, so there is nothing to look up`
      )
    }
    if (missing.length > 0) {
      warn(`Warning: no dependency matches ${missing.join(', ')}`)
    }
  }

  /**
   * One warning per registry that refused access (401/403). Those packages read as unavailable
   * just like a 404, so without it an expired or missing token looks exactly like packages that
   * do not exist. Names the origin only — never the token or the auth header.
   */
  private warnRefusedRegistries(
    denials: RegistryAccessDenial[],
    onEvent: StreamOutdatedPackagesCallback
  ): void {
    const byOrigin = new Map<string, { statuses: Set<number>; packages: number }>()
    for (const { origin, status } of denials) {
      const entry = byOrigin.get(origin) ?? { statuses: new Set<number>(), packages: 0 }
      entry.statuses.add(status)
      entry.packages++
      byOrigin.set(origin, entry)
    }
    const sorted = [...byOrigin].sort(([a], [b]) => a.localeCompare(b, 'en'))
    for (const [origin, { statuses, packages }] of sorted) {
      const codes = [...statuses].sort((a, b) => a - b).join('/')
      onEvent({
        type: 'warning',
        payload: {
          message: `Warning: ${origin} refused access (${codes}) for ${packages} package(s) — check the auth token for this registry in the config of your package manager`,
        },
      })
    }
  }

  public getOutdatedPackagesOnly(packages: PackageInfo[]): PackageInfo[] {
    return packages.filter((pkg) => pkg.isOutdated)
  }
}

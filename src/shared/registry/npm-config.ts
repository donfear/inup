import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import semver from 'semver'
import { PackageManagerDetector } from '../package-manager'
import type { PackageManager } from '../types'
import { findListingRoot, findPnpmWorkspace } from '../workspace'
import { asOlderBun, bunUserFiles, readBunEnvironment, readBunfig } from './bun-config'
import {
  foldersFrom,
  homeFolders,
  type NpmConfigSources,
  type NpmrcSource,
  once,
  pathAsWritten,
  readEnvironment,
  readMachineFiles,
  readNpmrc,
  unreadableSource,
} from './npmrc'
import { PNPM_SINCE, pnpmRcFiles, pnpmSource, readConfigYaml, readPnpmGlobals } from './pnpm-config'
import { readYarn1Config, readYarnrcYml, yarnSources } from './yarn-config'

/** How a package manager looks for a registry from a version on, for a project with this root. */
interface Way {
  since: string
  groups(root: string): NpmrcSource[][]
}

/**
 * Every version of pnpm 11 and newer from which something about registries is different, the newest
 * first.
 */
const PNPM_VERSIONS = ['12.6.0', '12.0.0', '11.28.0', '11.0.0', ...Object.values(PNPM_SINCE)].sort(
  semver.rcompare
)

/** These take every project below a pnpm-workspace.yaml for one of its members. */
const takesEveryProject = (version: string): boolean =>
  semver.satisfies(version, '<11.28.0 || >=12.0.0 <12.6.0')

/** Tells the package manager of a project without a lockfile and without `packageManager`. */
function managerOfFiles(root: string): PackageManager {
  const has = (name: string) => existsSync(join(root, name))
  if (has('.yarnrc.yml') || has('.yarnrc')) return 'yarn'
  return has('bunfig.toml') ? 'bun' : 'npm'
}

/** A folder as a program started there sees it: without links, in the case of the file system. */
function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder)
  } catch {
    return folder
  }
}

/** A source without its registries. */
const credentialsOf = (source: NpmrcSource): NpmrcSource => ({
  ...source,
  settings: new Map([...source.settings].filter(([key]) => key.startsWith('//'))),
})

/**
 * Everything that npm settings come from for the project in `folder`: the files that its package
 * manager reads, in its order.
 *
 * In a member of a workspace, npm, Bun, pnpm 11 and newer versions read the files of the root and
 * ignore the member's own `.npmrc`. Older versions of pnpm put the member's before the root's. They do
 * so in every project below the root, listed or not, and some newer versions read only the root's there.
 * Yarn 1 knows no root: it reads the member's, then the user's, then those of all folders above.
 *
 * Yarn 2 and newer read no `.npmrc`, pnpm 11 and newer no `npm_config_registry`, and Bun not every
 * `.npmrc` that npm does. They still count where nothing else names a registry: the public one would
 * learn the names otherwise.
 */
export function readNpmConfig(folder: string, chosen?: PackageManager): NpmConfigSources {
  const dir = realFolder(folder)
  const env = readEnvironment()

  const pnpm = findPnpmWorkspace(dir)
  const listing = findListingRoot(
    dir,
    (above) => chosen ?? PackageManagerDetector.detectQuietly(above) ?? 'npm'
  )
  // Of two workspaces that list the project, the nearer one says which package manager it is.
  const isPnpmMember = pnpm?.lists && pnpm.root.length >= (listing.root ?? '').length
  const packageManager =
    chosen ??
    (isPnpmMember ? 'pnpm' : PackageManagerDetector.detectQuietly(listing.root ?? dir)) ??
    (pnpm ? 'pnpm' : managerOfFiles(listing.root ?? dir))

  if (packageManager === 'pnpm' && pnpm?.unreadable) {
    return { orders: [{ groups: [[unreadableSource(pnpm.unreadable)]] }] }
  }

  const root = (packageManager === 'pnpm' ? pnpm?.lists && pnpm.root : listing.root) || dir
  const npmrc = once(readNpmrc)
  const npmrcIn = once(
    (place): NpmrcSource => ({ ...npmrc(join(place, '.npmrc')), owner: 'project' })
  )
  const ofUser = (file: string): NpmrcSource => ({ ...npmrc(file), owner: 'user' })
  const bunfig = once(readBunfig)
  const bunfigIn = (place: string) => bunfig(join(place, 'bunfig.toml'))
  const own = npmrcIn(dir)
  const machine = readMachineFiles(npmrc, env, npmrcIn(root), dir, packageManager)

  const ways: Record<PackageManager, () => Way[]> = {
    npm: () => [{ since: '0.0.0', groups: (top) => [[env, npmrcIn(top), ...machine]] }],
    yarn: () => {
      const yarnrc = once(readYarnrcYml)
      const npmrcFiles = (top: string) => [env, npmrcIn(top), ...machine]
      return [
        { since: '4.0.0', groups: (top) => [yarnSources(dir, 4, yarnrc), npmrcFiles(top)] },
        { since: '2.0.0', groups: (top) => [yarnSources(dir, 2, yarnrc), npmrcFiles(top)] },
        {
          since: '0.0.0',
          groups: () => {
            const { flags, variable, files } = readYarn1Config(dir)
            const above = foldersFrom(dir).slice(1).map(npmrcIn)
            return [[...flags, env, variable, own, ...machine, ...above, ...files]]
          },
        },
      ]
    },
    pnpm: () => {
      const outer = pnpm?.root ?? dir
      const yaml = once(readConfigYaml)
      // Without a version the installed pnpm runs. What the user's own places of any version name
      // counts where nothing else does: the public registry would learn the names otherwise.
      const anyVersion = (): NpmrcSource[][] => {
        if (version) return []
        const { variables, config, authFiles, auth } = readPnpmGlobals(PNPM_VERSIONS[0], yaml)
        const files = [...authFiles, ...pnpmRcFiles()].map(ofUser)
        return [[...variables, ...config, ...files, ...auth]]
      }
      const newer = (since: string) => (top: string) => {
        const members = takesEveryProject(since) ? outer : top
        const workspace = pnpm?.root === members ? [pnpmSource(pnpm.file, pnpm.settings)] : []
        const { variables, config, authFiles, auth, userFile } = readPnpmGlobals(since, yaml)
        // Only a project that says it is that old goes without the file a variable names, which
        // `actions/setup-node` writes the registry of a company and its token into.
        const named = userFile && (version || !userFile.onlyByVersion) ? userFile : undefined
        const moved =
          named && pathAsWritten(named.path, named.fromVariable ? process.cwd() : members)
        const [user, ...others] = moved
          ? readMachineFiles(npmrc, env, npmrcIn(root), dir, packageManager, moved)
          : machine
        const files = [npmrcIn(members), ...authFiles.map(ofUser), user, ...auth, ...others]
        const main = [...variables, credentialsOf(env), ...workspace, ...config, ...files]
        return [main, [env], ...anyVersion()]
      }
      return [
        ...PNPM_VERSIONS.map((since) => ({ since, groups: newer(since) })),
        {
          since: '0.0.0',
          groups: () => {
            // Where the file has `registries`, pnpm forgets those in every `.npmrc`. Nothing else in
            // it counts.
            const { registries } = pnpm?.settings ?? {}
            const workspace = pnpm ? [pnpmSource(pnpm.file, { registries })] : []
            const main = [env, own, npmrcIn(outer), ...machine, ...pnpmRcFiles().map(ofUser)]
            return [workspace, main, ...anyVersion()]
          },
        },
      ]
    },
    bun: () => {
      const bunEnv = readBunEnvironment()
      const homes = homeFolders().map((home) => ofUser(join(home, '.npmrc')))
      const groupsSince = (since: '1.4.4' | '1.4.0' | '0.0.0') => (top: string) => {
        const user = bunUserFiles(since)
        const isMoved = since === '1.4.4' && env.settings.has('userconfig')
        const npmrcs = [npmrcIn(top), ...(isMoved ? [machine[0]] : user.npmrcs.map(ofUser))]
        const written = [bunfigIn(top), ...user.bunfigs.map(bunfig)]
        const bunfigs = since === '1.4.4' ? written : written.map(asOlderBun)
        const files = since === '0.0.0' ? [...npmrcs, ...bunfigs] : [...bunfigs, ...npmrcs]
        // A token in a variable is for the registry that Bun asks, not for one of these.
        const passedOver = [{ ...bunEnv, credentials: [] }, env, npmrcIn(top), ...homes, ...machine]
        return [[bunEnv, env, ...files], passedOver]
      }
      return [
        { since: '1.4.4', groups: groupsSince('1.4.4') },
        { since: '1.4.0', groups: groupsSince('1.4.0') },
        { since: '0.0.0', groups: groupsSince('0.0.0') },
      ]
    },
  }

  const top = packageManager === 'pnpm' ? (pnpm?.root ?? dir) : root
  const version =
    PackageManagerDetector.usedVersion(top, packageManager) ??
    PackageManagerDetector.usedVersion(dir, packageManager)
  const known = ways[packageManager]()
  const newest = known.find(({ since }) => !version || semver.gte(version, since)) as Way
  const config: NpmConfigSources = { orders: [{ groups: newest.groups(root) }] }
  for (const { groups } of version ? [] : known.slice(1)) {
    config.orders.push({
      groups: groups(root),
      dependsOn: `the version of ${packageManager}`,
      remedy: '"packageManager" in package.json can say which version it is',
    })
  }

  const counts = config.orders.some(({ groups }) => groups.some((group) => group.includes(own)))
  if (!counts && [...own.settings.keys()].some((key) => /^\/\/|(^|:)registry$/.test(key))) {
    config.ignored = own.name
  }

  for (const { file, reason } of packageManager === 'pnpm' ? [] : listing.unreadable) {
    const place = dirname(file)
    const beside = [npmrcIn(place), ...(packageManager === 'bun' ? [bunfigIn(place)] : [])]
    // The user's own file is read anyway, and never as the one of a project.
    const isUsed = (source: NpmrcSource) =>
      source.name !== machine[0].name && (source.settings.size > 0 || source.unreadable)
    if (!beside.some(isUsed)) continue
    config.orders.push({
      groups: newest.groups(place),
      dependsOn: `${file}, which could not be read (${reason})`,
    })
  }
  return config
}

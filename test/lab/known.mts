import { type Declaration, traitsOf, type UpgradeCase } from './upgrades.mts'

// What `pnpm lab upgrades` finds on main and nobody has fixed yet. A failure is one of these when it
// breaks the same rule and its repository, made small, has everything special that the example has.
// It is counted, and anything else makes the run fail. Every run also upgrades the examples: whoever
// fixes one is told to delete it.

export interface Known {
  check: string
  why: string
  example: UpgradeCase
  /** What is special about the example. */
  traits: string[]
}

const uses = (spec = '^1.0.0', type: Declaration['type'] = 'dependencies'): Declaration[] => [
  { type, name: 'pkg', spec },
]
const versions = (...all: string[]) => ({
  packages: { pkg: Object.fromEntries(all.map((version) => [version, 400])) },
})
const root = (spec?: string) => ({ manifests: [{ dir: '', declares: uses(spec) }] })
const nested = (manifest: Partial<UpgradeCase['manifests'][0]>, ...others: string[]) => ({
  manifests: [
    ...['', ...others].map((dir) => ({ dir, declares: [] })),
    { dir: 'examples/demo', declares: uses(), ...manifest },
  ],
})

function known(check: string, why: string, special: Partial<UpgradeCase>): Known {
  const example: UpgradeCase = {
    ...{ manager: 'npm', target: 'minor', how: 'apply', catalogs: [] },
    ...{ ...root(), ...versions('1.0.0', '1.1.0', '2.0.0') },
    ...special,
  }
  return { check, why, example, traits: traitsOf(example) }
}

export const KNOWN: Known[] = [
  known('silent-skip', 'says "up to date" and nothing of a range it left alone, as 1.x', {
    ...root('1.x'),
  }),
  known('silent-skip', 'says "up to date" and nothing of a catalog that is missing', {
    ...root('catalog:'),
  }),
  known('should-have-stayed', 'the scan follows links out of the repository', {
    ...nested({ dir: 'linked', linked: true }),
  }),
  known('install', "a nested project gets the root's package manager, not that of its lockfile", {
    ...nested({ own: 'yarn' }),
  }),
  known('install', 'a nested project outside the workspace is installed at the root of it', {
    ...nested({ own: 'npm' }, 'packages/one'),
  }),
  known('not-upgraded', 'a patch for one version holds back the upgrade of another', {
    ...{ manager: 'pnpm', patches: ['pkg@1.1.0'] },
    manifests: [
      { dir: '', declares: uses('^2.0.0') },
      { dir: 'packages/one', declares: uses('^1.1.0') },
    ],
    ...versions('1.0.0', '1.1.0', '2.0.0', '2.1.0'),
  }),
  known('not-upgraded', 'patches count where pnpm 11 and newer no longer read them', {
    ...{ ...root('1.0.0'), manager: 'pnpm', packageManager: 'pnpm@12.21.0' },
    ...{ patches: ['pkg@1.0.0'], patchesInManifest: true },
  }),
  known('wrong-version', "versions above the registry's latest tag are offered", {
    ...{ ...versions('1.0.0', '1.1.0', '1.2.0'), latest: { pkg: '1.1.0' } },
  }),
  known('should-have-stayed', "versions above the registry's latest tag are offered", {
    ...{ ...versions('1.0.0', '1.1.0'), latest: { pkg: '1.0.0' } },
  }),
  known('wrong-version', 'the day that pnpm and Yarn wait by themselves is not counted', {
    ...{ manager: 'yarn', packageManager: 'yarn@4.19.0' },
    packages: { pkg: { '1.0.0': 400, '1.1.0': 400, '1.2.0': 0 } },
  }),
  known('should-have-stayed', 'the day that pnpm and Yarn wait by themselves is not counted', {
    ...{ manager: 'yarn', packageManager: 'yarn@4.19.0' },
    packages: { pkg: { '1.0.0': 400, '1.1.0': 0 } },
  }),
  known('should-have-stayed', 'a member that others depend on by version is looked up', {
    manifests: [
      { dir: '', declares: uses() },
      { dir: 'packages/one', declares: [], is: { name: 'pkg', version: '1.0.0' } },
    ],
  }),
  known('should-have-stayed', 'builds with a commit in the version are compared by its hash', {
    ...root('^3.0.0-canary-1620f7b9-20261111'),
    ...versions('3.0.0-canary-1620f7b9-20261111', '3.0.0-canary-2363bc2b-20261105'),
  }),
  known('wrong-version', '--target latest takes a beta to the release candidate of another major', {
    ...{ ...root('^1.0.0-beta.1'), target: 'latest' },
    ...versions('1.0.0-beta.1', '2.0.0', '3.0.0-rc.1'),
  }),
]

// A file on one line has all of its versions there, so whatever is wrong with one of them looks alike.
const onOneLine = ['wrong-version', 'not-upgraded', 'should-have-stayed']

export const knownFailure = (check: string, traits: string[]): Known | undefined =>
  KNOWN.find(
    (one) =>
      (one.check === check ||
        (traits.includes('one-line') &&
          onOneLine.includes(check) &&
          onOneLine.includes(one.check))) &&
      one.traits.every((trait) => traits.includes(trait))
  )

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
  known('report', '--apply --json does not say which upgrades it made', { how: 'json' }),
  known(
    'silent-skip',
    'the picker says "up to date" and nothing of a range it left alone, as 1.x',
    {
      ...{ ...root('1.x'), how: 'picker' },
    }
  ),
  known('silent-skip', 'the picker says "up to date" and nothing of a catalog that is missing', {
    ...{ ...root('catalog:'), how: 'picker' },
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
  known('not-upgraded', 'a catalog entry counts as a peer range when a peer is read first', {
    manager: 'pnpm',
    manifests: [
      { dir: '', declares: uses('catalog:', 'peerDependencies') },
      { dir: 'packages/one', declares: uses('catalog:') },
    ],
    catalogs: [{ catalog: 'default', name: 'pkg', spec: '^1.0.0' }],
  }),
  known('wrong-version', '--target latest takes a beta to the release candidate of another major', {
    ...{ ...root('^1.0.0-beta.1'), target: 'latest' },
    ...versions('1.0.0-beta.1', '2.0.0', '3.0.0-rc.1'),
  }),
  known('wrong-version', 'ignoreMajor lets an exact 0.x version go to a new minor', {
    ...{ ...root('0.2.3'), ignoreMajor: ['pkg'], ...versions('0.2.3', '0.2.9', '0.3.0') },
  }),
  known('should-have-stayed', 'ignoreMajor lets an exact 0.x version go to a new minor', {
    ...{ ...root('0.2.3'), ignoreMajor: ['pkg'], ...versions('0.2.3', '0.3.0') },
  }),
  known('second-run', '--save-exact makes ^0.2.3 a pin, which then goes to a new minor', {
    ...{ ...root('^0.2.3'), saveExact: true, ...versions('0.2.3', '0.2.9', '0.3.0') },
  }),
]

export const knownFailure = (check: string, traits: string[]): Known | undefined =>
  KNOWN.find((one) => one.check === check && one.traits.every((trait) => traits.includes(trait)))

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

const uses = (spec = '^1.0.0'): Declaration[] => [{ type: 'dependencies', name: 'pkg', spec }]
const versions = (...all: string[]) => ({
  packages: { pkg: Object.fromEntries(all.map((version) => [version, 400])) },
})
const root = (spec?: string) => ({ manifests: [{ dir: '', declares: uses(spec) }] })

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
  known('not-upgraded', 'patches count where pnpm 11 and newer no longer read them, in a catalog', {
    ...{ ...root('catalog:'), manager: 'pnpm', packageManager: 'pnpm@12.21.0' },
    ...{ patches: ['pkg@1.0.0'], patchesInManifest: true },
    catalogs: [{ catalog: 'default', name: 'pkg', spec: '^1.0.0' }],
  }),
  known('wrong-version', 'the day that pnpm and Yarn wait by themselves is not counted', {
    ...{ manager: 'yarn', packageManager: 'yarn@4.19.0' },
    packages: { pkg: { '1.0.0': 400, '1.1.0': 400, '1.2.0': 0 } },
  }),
  known('should-have-stayed', 'the day that pnpm and Yarn wait by themselves is not counted', {
    ...{ manager: 'yarn', packageManager: 'yarn@4.19.0' },
    packages: { pkg: { '1.0.0': 400, '1.1.0': 0 } },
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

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
  known('wrong-version', '--target latest takes a beta to the release candidate of another major', {
    ...{ ...root('^1.0.0-beta.1'), target: 'latest' },
    ...versions('1.0.0-beta.1', '2.0.0', '3.0.0-rc.1'),
  }),
]

export const knownFailure = (check: string, traits: string[]): Known | undefined =>
  KNOWN.find((one) => one.check === check && one.traits.every((trait) => traits.includes(trait)))

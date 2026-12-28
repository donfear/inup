import type { Catalog, Declaration, Manifest, UpgradeCase } from './upgrades.mts'

// Repositories that random ones are rarely or never like, and that inup gets right. Every
// `pnpm lab upgrades` upgrades them too, so that it stays that way.

const use = (
  name: string,
  spec: string,
  type: Declaration['type'] = 'dependencies'
): Declaration => ({ type, name, spec })
const at = (dir: string, ...declares: Declaration[]): Manifest => ({ dir, declares })
const entry = (catalog: string, name: string, spec: string): Catalog => ({ catalog, name, spec })

const PKG = { '1.0.0': 400, '1.0.5': 390, '1.9.0': 300, '3.0.0': 200 }
const REACT = { '17.0.0': 900, '17.0.2': 800, '18.0.0': 700, '18.3.1': 500, '19.2.0': 100 }

type Example = Pick<UpgradeCase, 'manifests' | 'packages'> & Partial<UpgradeCase>

export const EXAMPLES: Record<string, Example> = {
  'the same package in three sections': {
    manifests: [
      at(
        '',
        use('pkg', '1.0.0'),
        use('pkg', '~1.0.0', 'devDependencies'),
        use('pkg', '>=1.0.0', 'optionalDependencies')
      ),
    ],
    packages: { pkg: PKG },
  },
  'an optional peer that is a dev dependency as well': {
    manifests: [
      {
        ...at(
          '',
          use('pkg', '^1.0.0', 'peerDependencies'),
          use('pkg', '^1.0.0', 'devDependencies')
        ),
        decoys: true,
      },
    ],
    packages: { pkg: PKG },
  },
  'nothing but an optional peer': {
    manifests: [{ ...at('', use('pkg', '^1.0.0', 'peerDependencies')), decoys: true }],
    packages: { pkg: PKG },
  },
  'overrides in a member, where they mean nothing': {
    manifests: [at(''), { ...at('packages/a', use('pkg', '^1.0.0')), decoys: true }],
    packages: { pkg: PKG },
  },
  'overrides that point to the catalog': {
    manager: 'pnpm',
    manifests: [
      { ...at('', use('pkg', 'catalog:')), decoys: true },
      { ...at('packages/a', use('pkg', 'catalog:legacy')), decoys: true },
    ],
    catalogs: [entry('default', 'pkg', '^1.0.0'), entry('legacy', 'pkg', '~1.0.0')],
    packages: { pkg: PKG },
  },
  'folders in a catalog': {
    manager: 'pnpm',
    manifests: [at('', use('pkg', 'catalog:'), use('one', 'catalog:'), use('two', 'catalog:'))],
    catalogs: [
      entry('default', 'pkg', '^1.0.0'),
      entry('default', 'one', 'file:../one'),
      entry('default', 'two', 'link:../two'),
    ],
    packages: { pkg: PKG, one: PKG, two: PKG },
  },
  'started in a member whose catalog entry another one uses too': {
    ...{ manager: 'pnpm', from: 'packages/a' },
    manifests: [
      at(''),
      at('packages/a', use('pkg', 'catalog:')),
      at('packages/b', use('pkg', 'catalog:'), use('other', 'catalog:')),
    ],
    catalogs: [entry('default', 'pkg', '^1.0.0'), entry('default', 'other', '^1.0.0')],
    packages: { pkg: PKG, other: PKG },
  },
  'two majors in two members': {
    manifests: [
      at(''),
      at('packages/a', use('react', '^17.0.0')),
      at('packages/b', use('react', '^18.0.0')),
    ],
    packages: { react: REACT },
  },
  'two versions below 1.0.0 in two members': {
    manager: 'yarn',
    manifests: [
      at(''),
      at('packages/a', use('pkg', '^0.1.0')),
      at('packages/b', use('pkg', '^0.2.0')),
    ],
    packages: { pkg: { '0.1.0': 400, '0.1.9': 300, '0.2.0': 200, '0.2.7': 100, '1.0.0': 50 } },
  },
  'an exact version, ^ and ~ in three members': {
    manifests: [
      at(''),
      at('packages/a', use('pkg', '1.0.0')),
      at('packages/b', use('pkg', '^1.0.0')),
      at('packages/c', use('pkg', '~1.0.0')),
    ],
    packages: { pkg: PKG },
  },
  'one member uses the catalog, others have a range of their own': {
    manager: 'pnpm',
    manifests: [
      at(''),
      at('packages/a', use('react', 'catalog:')),
      at('packages/b', use('react', '^18.0.0')),
      at('packages/c', use('react', '~18.0.0', 'devDependencies')),
    ],
    catalogs: [entry('default', 'react', '^18.0.0')],
    packages: { react: REACT },
  },
  'a catalog for each major': {
    manager: 'pnpm',
    manifests: [
      at(''),
      at('packages/a', use('react', 'catalog:react17')),
      at('packages/b', use('react', 'catalog:react18')),
    ],
    catalogs: [entry('react17', 'react', '^17.0.0'), entry('react18', 'react', '^18.0.0')],
    packages: { react: REACT },
  },
  'the major before, kept under another name': {
    manifests: [at('', use('react', '^18.0.0'), use('react-17', 'npm:react@^17.0.0'))],
    packages: { react: REACT },
  },
  'a member that is a major ahead of what others use': {
    manifests: [
      at(''),
      { ...at('packages/ui'), is: { name: 'ui', version: '2.0.0' } },
      at('packages/app', use('ui', '^1.0.0')),
    ],
    packages: { ui: { '1.0.0': 400, '1.9.0': 100 } },
  },
  'members that are not on the registry': {
    manifests: [
      at(''),
      { ...at('packages/ui'), is: { name: '@acme/ui', version: '0.0.0-private' } },
      { ...at('packages/x'), is: { name: '@acme/x', version: '1.2.3' } },
      at('packages/app', use('@acme/ui', '0.0.0-private'), use('@acme/x', '1.2.3')),
    ],
    packages: {},
  },
  'patches in package.json, for a pnpm that reads them': {
    ...{ manager: 'pnpm', packageManager: 'pnpm@10.20.0' },
    ...{ patches: ['pkg@1.0.0'], patchesInManifest: true },
    manifests: [at('', use('pkg', '1.0.0'))],
    packages: { pkg: PKG },
  },
  'a suffix that is no prerelease to its author': {
    manifests: [at('', use('pkg', '1.4.5-lts.1'))],
    packages: { pkg: { '1.4.5-lts.1': 400, '1.4.5-lts.2': 300, '2.0.0': 200 } },
  },
  'a version above the latest tag': {
    manifests: [at('', use('pkg', '^6.0.0'))],
    ...{ packages: { pkg: { '5.4.0': 100, '6.0.0': 200 } }, latest: { pkg: '5.4.0' } },
  },
  'the latest tag on a placeholder': {
    manifests: [at('', use('pkg', '^1.0.0'))],
    packages: { pkg: { '0.0.0-0': 1, '1.0.0': 400, '1.2.0': 100 } },
    latest: { pkg: '0.0.0-0' },
  },
  'a latest tag within the range, on a version that is too young': {
    ...{ manager: 'pnpm', cooldownDays: 7 },
    manifests: [at('', use('pkg', '^1.0.0'))],
    packages: { pkg: { '1.0.0': 400, '1.1.0': 300, '1.2.0': 1, '1.3.0': 200, '2.0.0': 100 } },
    latest: { pkg: '1.2.0' },
  },
  'a version published by accident, and a broken one in the range': {
    manifests: [at('', use('pkg', '^1.0.0'), use('old', '^1.0.0'))],
    packages: { pkg: { ...PKG, '1000.0.0': 10 }, old: { '1.0.0': 400, '1.1.0': 300 } },
    deprecated: { pkg: ['1.9.0', '1000.0.0'], old: ['1.0.0', '1.1.0'] },
  },
  'the latest tag on an alpha of the next major': {
    manifests: [at('', use('pkg', '1.0.0'))],
    packages: { pkg: { '1.0.0': 400, '2.0.0-alpha.1': 1 } },
    latest: { pkg: '2.0.0-alpha.1' },
  },
  'a beta, with a stable major and the candidate of another one after it': {
    manifests: [at('', use('pkg', '^1.0.0-beta.1'))],
    packages: { pkg: { '1.0.0-beta.1': 400, '2.0.0': 300, '3.0.0-rc.1': 1 } },
  },
  'a build with a commit in its version': {
    manifests: [at('', use('pkg', '3.0.0-canary-1620f7b9-20261111'))],
    packages: {
      pkg: {
        '2.9.0': 100,
        '3.0.0-canary-1620f7b9-20261111': 47,
        '3.0.0-canary-2363bc2b-20261105': 53,
      },
    },
  },
  'a beta of a version that was never released': {
    manifests: [at('', use('pkg', '~10.0.0-beta.6'))],
    packages: { pkg: { '9.0.0': 500, '10.0.0-beta.6': 100, '10.0.0-beta.7': 90 } },
  },
  'a registry with builds of branches': {
    manifests: [at('', use('pkg', '^0.1.5'))],
    packages: { pkg: { '0.1.5': 400, '0.1.6-branch.1': 10, '0.2.0-branch.7': 5 } },
    latest: { pkg: '0.1.6-branch.1' },
  },
  'a version in use that is itself inside the cooldown': {
    ...{ manager: 'pnpm', cooldownDays: 7 },
    manifests: [at('', use('young', '^1.2.0'), use('pkg', '^1.0.0'))],
    packages: { young: { '1.0.0': 400, '1.2.0': 2 }, pkg: PKG },
  },
}

/** Every example, once in its range and once to the latest version, each time in another way. */
export const exampleCases = (): { what: string; one: UpgradeCase }[] =>
  Object.entries(EXAMPLES).flatMap(([what, example], index) =>
    (['minor', 'latest'] as const).map((target, second) => ({
      what: `${what}, --target ${target}`,
      one: {
        ...{ manager: 'npm' as const, catalogs: [], target },
        how: (['apply', 'json', 'picker'] as const)[(index + second) % 3],
        ...example,
      },
    }))
  )

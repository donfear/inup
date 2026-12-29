import { describe, expect, it } from 'vitest'
import { KNOWN, knownFailure } from '../../lab/known.mts'
import {
  changesOf,
  installsOf,
  mainFinding,
  randomUpgrade,
  render,
  repeatable,
  shrinkCase,
  traitsOf,
  type UpgradeCase,
  upgradeOf,
} from '../../lab/upgrades.mts'

const VERSIONS = ['0.0.3', '0.0.4', '0.2.3', '0.2.9', '0.3.0', '1.2.3', '1.2.9', '1.9.0', '2.0.0']

function repository(over: Partial<UpgradeCase> = {}): UpgradeCase {
  return {
    manager: 'npm',
    manifests: [
      { dir: '', declares: [{ type: 'dependencies', name: 'pkg', spec: '^1.2.3' }] },
      { dir: 'packages/one', declares: [{ type: 'devDependencies', name: 'pkg', spec: '^1.2.3' }] },
    ],
    catalogs: [],
    packages: { pkg: Object.fromEntries(VERSIONS.map((version) => [version, 400])) },
    target: 'minor',
    how: 'apply',
    ...over,
  }
}

// The tables of docs/guide/ci.md and configuration.md, so that nobody bends the lab to fit inup.
describe('upgradeOf', () => {
  it.each([
    ['^1.2.3', '^1.9.0', '^1.2.9', '^2.0.0'],
    ['~1.2.3', '~1.2.9', '~1.2.9', '~2.0.0'],
    ['1.2.3', '1.9.0', '1.2.9', '2.0.0'],
    ['=1.2.3', '=1.9.0', '=1.2.9', '=2.0.0'],
    ['>=1.2.3', '>=1.9.0', '>=1.2.9', '>=2.0.0'],
    ['^v1.2.3', '^v1.9.0', '^v1.2.9', '^v2.0.0'],
    ['^0.2.3', '^0.2.9', '^0.2.9', '^2.0.0'],
    ['^0.0.3', null, null, '^2.0.0'],
    ['0.2.3', '0.2.9', '0.2.9', '2.0.0'],
    ['>=0.2.3', '>=0.2.9', '>=0.2.9', '>=2.0.0'],
    ['0.0.3', null, null, '2.0.0'],
    ['~0.0.3', '~0.0.4', '~0.0.4', '~2.0.0'],
    ['^2.0.0', null, null, null],
  ])('takes %s to %s, with patch to %s and with latest to %s', (spec, minor, patch, latest) => {
    expect(upgradeOf(repository(), 'pkg', spec)).toBe(minor)
    expect(upgradeOf(repository({ target: 'patch' }), 'pkg', spec)).toBe(patch)
    expect(upgradeOf(repository({ target: 'latest' }), 'pkg', spec)).toBe(latest)
  })

  it.each(['1.x', '^1.2', '1', '*', '>=1.2.3 <2', '1.2.3 || 2.0.0', 'latest', 'npm:pkg@^1.2.3'])(
    'leaves %s as it is',
    (spec) => expect(upgradeOf(repository({ target: 'latest' }), 'pkg', spec)).toBeNull()
  )

  it('honors the config and the flags', () => {
    const to = (over: Partial<UpgradeCase>, spec = '^1.2.3') =>
      upgradeOf(repository({ target: 'latest', ...over }), 'pkg', spec)
    expect(to({ ignore: ['pkg'] })).toBeNull()
    expect(to({ only: ['other'] })).toBeNull()
    expect(to({ only: ['pkg'] })).toBe('^2.0.0')
    expect(to({ ignoreMajor: ['pkg'] })).toBe('^1.9.0')
    expect(to({ ignoreMajor: ['pkg'] }, '^0.2.3')).toBe('^0.2.9')
    expect(to({ saveExact: true })).toBe('2.0.0')
    expect(to({ cooldownDays: 7, packages: { pkg: { '1.2.4': 30, '2.0.0': 3 } } })).toBe('^1.2.4')
    expect(to({ manager: 'pnpm', patches: ['pkg@1.2.3'] })).toBeNull()
    expect(to({ manager: 'pnpm', patches: ['pkg'] })).toBe('^2.0.0')
  })
})

describe('changesOf', () => {
  it('never writes a peer range, a file outside the repository or a project that was not scanned', () => {
    const declares = [{ type: 'dependencies' as const, name: 'pkg', spec: '^1.2.3' }]
    const one = repository({
      manifests: [
        { dir: '', declares: [{ type: 'peerDependencies', name: 'pkg', spec: '^1.2.3' }] },
        { dir: 'packages/one', declares },
        { dir: 'packages/two', declares },
        { dir: 'linked', declares, linked: true },
      ],
    })
    const files = (from?: string) => changesOf({ ...one, from }).map(({ file }) => file)
    expect(files()).toEqual(['packages/one/package.json', 'packages/two/package.json'])
    expect(files('packages/two')).toEqual(['packages/two/package.json'])
  })

  it('writes a catalog entry once, when something other than a peer uses it', () => {
    const use = (type: 'peerDependencies' | 'dependencies') => ({
      ...{ type, name: 'pkg', spec: 'catalog:' },
    })
    const one = (...types: ('peerDependencies' | 'dependencies')[]) =>
      changesOf(
        repository({
          manager: 'pnpm',
          manifests: types.map((type, index) => ({
            dir: index === 0 ? '' : `packages/${index}`,
            declares: [use(type)],
          })),
          catalogs: [{ catalog: 'default', name: 'pkg', spec: '^1.2.3' }],
        })
      )
    expect(one('peerDependencies')).toEqual([])
    expect(one('peerDependencies', 'dependencies', 'dependencies')).toEqual([
      {
        ...{ file: 'pnpm-workspace.yaml', type: 'catalog', catalog: 'default', name: 'pkg' },
        ...{ from: '^1.2.3', to: '^1.9.0' },
      },
    ])
  })
})

describe('changesOf a member that others depend on by version', () => {
  const declares = [{ type: 'dependencies' as const, name: 'pkg', spec: '^1.2.3' }]
  const files = (version: string, over: Partial<UpgradeCase> = {}) =>
    changesOf(
      repository({
        manifests: [
          { dir: '', declares },
          { dir: 'packages/one', declares: [], is: { name: 'pkg', version } },
          { dir: 'examples/demo', declares, own: 'npm' },
        ],
        ...over,
      })
    ).map(({ file }) => file)

  it('leaves what the workspace links', () => {
    expect(files('1.2.3')).toEqual(['examples/demo/package.json'])
  })

  it.each([
    ['the member does not fit the range', '0.0.1', {}],
    ['pnpm links nothing unless told', '1.2.3', { manager: 'pnpm' as const }],
  ])('takes the registry when %s', (_, version, over) => {
    expect(files(version, over)).toEqual(['package.json', 'examples/demo/package.json'])
  })

  it('takes the registry for what a member declares under its own name', () => {
    const one = repository()
    one.manifests[1].is = { name: 'pkg', version: '1.2.3' }
    expect(changesOf(one).map(({ file }) => file)).toEqual(['packages/one/package.json'])
  })

  it('gives the member its name and version', () => {
    const one = repository()
    one.manifests[1].is = { name: 'pkg', version: '1.2.3' }
    expect(JSON.parse(render(one)['packages/one/package.json'])).toMatchObject({
      name: 'pkg',
      version: '1.2.3',
    })
  })
})

describe('changesOf a repository with a pnpm patch', () => {
  it('holds the package back in the workspace, not in a project beside it', () => {
    const declares = [{ type: 'dependencies' as const, name: 'pkg', spec: '^1.2.3' }]
    const manifests = ['', 'packages/one', 'examples/demo'].map((dir) => ({ dir, declares }))
    const changes = changesOf(repository({ manager: 'pnpm', manifests, patches: ['pkg@1.2.3'] }))
    expect(changes.map(({ file }) => file)).toEqual(['examples/demo/package.json'])
  })
})

describe('render', () => {
  it('changes nothing but the versions, whatever the file looks like', () => {
    for (const layout of ['tabs', 'crlf', 'bom', 'one-line', 'no-final-newline'] as const) {
      const one = repository()
      Object.assign(one.manifests[0], { layout, decoys: true })
      const before = render(one)['package.json']
      const after = render(one, changesOf(one))['package.json']
      // The first section of that name is a decoy, and so are the ones after the second.
      const real = before.indexOf('"dependencies":', before.indexOf('"dependencies":') + 1)
      const at = before.indexOf('^1.2.3', real)
      expect(after).toBe(`${before.slice(0, at)}^1.9.0${before.slice(at + 6)}`)
      // The decoys still have the old one.
      expect(after.match(/\^1\.2\.3/g)?.length).toBe(5)
    }
  })
})

describe('installsOf', () => {
  const declares = [{ type: 'dependencies' as const, name: 'pkg', spec: '^1.2.3' }]
  const [root, member] = repository().manifests
  const template = { dir: 'templates/app', declares }
  const demo = (own: 'npm' | 'pnpm' | 'yarn') => ({ dir: 'examples/demo', declares, own })
  const [NPM, PNPM, YARN] = [
    ...['npm install', 'pnpm install --no-frozen-lockfile', 'yarn install --no-immutable'],
  ]

  it.each([
    ['members once at the root', 'npm', [root, member], [`${NPM} in .`]],
    ['no template in a workspace', 'npm', [root, member, template], [`${NPM} in .`]],
    [
      ...(['any nested project without a workspace', 'yarn', [root, template]] as const),
      [`${YARN} in .`, `${YARN} in templates/app`],
    ],
    [
      ...(['a project of its own with its own package manager', 'npm'] as const),
      [root, member, demo('yarn')],
      [`${NPM} in .`, `${YARN} in examples/demo`],
    ],
    [
      ...(['one below a pnpm workspace as one outside of it', 'pnpm'] as const),
      [root, member, demo('pnpm')],
      [`${PNPM} --ignore-workspace in examples/demo`, `${PNPM} in .`],
    ],
    [
      ...(['one of pnpm below another workspace', 'npm', [root, member, demo('pnpm')]] as const),
      [`${NPM} in .`, `${PNPM} in examples/demo`],
    ],
  ] as const)('has %s', (_name, manager, manifests, installs) => {
    expect(installsOf(repository({ manager, manifests: [...manifests] }))).toEqual(installs)
  })
})

describe('randomUpgrade', () => {
  it('makes the same repository from the same seed, and all kinds from many', () => {
    expect(randomUpgrade(7)).toEqual(randomUpgrade(7))
    const seen = new Set(
      Array.from({ length: 400 }, (_, seed) => traitsOf(randomUpgrade(seed))).flat()
    )
    for (const trait of [
      ...['another package manager', 'bom', 'catalog', 'cooldownDays', 'crlf', 'decoys', 'from'],
      ...['ignore', 'ignoreMajor', 'json', 'latest', 'one-line', 'only', 'patch', 'patches'],
      ...['peerDependencies', 'picker', 'prerelease', 'project of its own', 'saveExact', 'symlink'],
      ...['tabs', 'template', 'verify', 'failing install', 'workspace', 'below 1.0.0'],
      'member by version',
    ]) {
      expect(seen).toContain(trait)
    }
  })
})

describe('shrinkCase', () => {
  it('keeps only what the failure needs, in its plainest form', async () => {
    const seed = Array.from({ length: 500 }, (_, index) => index).find((index) => {
      const traits = traitsOf(randomUpgrade(index))
      return ['bom', 'saveExact', 'workspace'].every((trait) => traits.includes(trait))
    }) as number
    // As if inup failed on a byte order mark together with --save-exact.
    const fails = async (one: UpgradeCase) =>
      one.saveExact === true && one.manifests.some(({ layout }) => layout === 'bom')
    const small = await shrinkCase(randomUpgrade(seed), fails)
    expect(await fails(small)).toBe(true)
    expect(traitsOf(small).filter((trait) => trait !== 'workspace')).toEqual(['bom', 'saveExact'])
    expect(small.manifests.flatMap(({ declares }) => declares)).toEqual([])
    expect(small.packages).toEqual({})
  })
})

describe('traitsOf', () => {
  it('sees a range the same way in a package.json and in a catalog', () => {
    const dependency = (spec: string) => [{ type: 'dependencies' as const, name: 'pkg', spec }]
    const plain = repository({ manifests: [{ dir: '', declares: dependency('0.2.3') }] })
    const catalog = repository({
      manifests: [{ dir: '', declares: dependency('catalog:') }],
      catalogs: [{ catalog: 'default', name: 'pkg', spec: '0.2.3' }],
    })
    expect(traitsOf(plain)).toEqual(['below 1.0.0', 'pin'])
    expect(traitsOf(catalog)).toEqual(['below 1.0.0', 'catalog', 'pin'])
  })

  it.each(['1.x', '^1.2', '1.2.3 || 2.0.0', 'latest', 'npm:pkg@^1.2.3'])(
    'has one name for every range inup does not touch: %s',
    (spec) => {
      const declares = [{ type: 'dependencies' as const, name: 'pkg', spec }]
      expect(traitsOf(repository({ manifests: [{ dir: '', declares }] }))).toEqual([
        'range left alone',
      ])
    }
  )

  it('knows what is special about a plain one', () => {
    const declares = [{ type: 'dependencies' as const, name: 'pkg', spec: '~0.2.3-beta.1' }]
    expect(traitsOf(repository({ manifests: [{ dir: '', declares }] }))).toEqual([
      ...['below 1.0.0', 'prerelease', 'tilde'],
    ])
  })
})

describe('repeatable', () => {
  it('leaves out ~ with --save-exact: the pin it writes may move within the major', () => {
    const one = (spec: string, saveExact = true) =>
      repository({
        manifests: [{ dir: '', declares: [{ type: 'dependencies', name: 'pkg', spec }] }],
        saveExact,
      })
    expect(repeatable(one('^1.2.3'))).toBe(true)
    expect(repeatable(one('~1.2.3', false))).toBe(true)
    expect(repeatable(one('~1.2.3'))).toBe(false)
  })
})

describe('mainFinding', () => {
  it('is the one closest to the cause', () => {
    const findings = ['report', 'install', 'should-have-stayed'].map((check) => ({
      ...{ check, detail: '' },
    }))
    expect(mainFinding(findings).check).toBe('should-have-stayed')
  })
})

describe('knownFailure', () => {
  it('goes by the check and by everything the entry names', () => {
    const missing = KNOWN.find(({ traits }) => traits.includes('catalog'))
    expect(knownFailure('silent-skip', ['catalog', 'tabs'])).toBe(missing)
    expect(knownFailure('wrong-version', ['catalog'])).toBeUndefined()
    expect(knownFailure('silent-skip', ['tabs'])).toBeUndefined()
  })

  it('has no entry that would explain too much', () => {
    expect(KNOWN.filter(({ traits }) => traits.length === 0)).toEqual([])
    for (const one of KNOWN) expect(knownFailure(one.check, one.traits)).toBe(one)
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fetchVulnerabilities: vi.fn() }))

vi.mock('../../../../src/features/audit/vulnerability-checker', () => ({
  fetchVulnerabilities: mocks.fetchVulnerabilities,
}))

import {
  type AuditFailure,
  auditKey,
  fetchVulnerabilitiesPerVersion,
} from '../../../../src/features/audit/per-version-audit'

const advisoryFor = (packageName: string, version: string) => ({
  packageName,
  highestSeverity: 'high',
  vulnerabilities: [
    { id: 1, title: version, severity: 'high', url: 'u', vulnerable_versions: '*' },
  ],
})

describe('fetchVulnerabilitiesPerVersion', () => {
  beforeEach(() => {
    mocks.fetchVulnerabilities.mockReset()
    // Echo the requested version back as the advisory title, for every package.
    mocks.fetchVulnerabilities.mockImplementation(
      async (packages: Map<string, string>) =>
        new Map(Array.from(packages, ([name, version]) => [name, advisoryFor(name, version)]))
    )
  })

  it('sends one request when no name repeats', async () => {
    const results = await fetchVulnerabilitiesPerVersion([
      { name: 'lodash', version: '^4.17.21' },
      { name: 'react', version: '^19.0.0' },
    ])

    expect(mocks.fetchVulnerabilities).toHaveBeenCalledTimes(1)
    expect(mocks.fetchVulnerabilities).toHaveBeenCalledWith(
      new Map([
        ['lodash', '^4.17.21'],
        ['react', '^19.0.0'],
      ]),
      { onFailure: expect.any(Function) }
    )
    expect(Array.from(results.keys())).toEqual(['lodash@^4.17.21', 'react@^19.0.0'])
  })

  it('splits repeated names into rounds and keys each result by its own version', async () => {
    const results = await fetchVulnerabilitiesPerVersion([
      { name: 'lodash', version: '^3.10.1' },
      { name: 'react', version: '^19.0.0' },
      { name: 'lodash', version: '^4.17.21' },
      { name: 'lodash', version: '^3.10.1' },
    ])

    // One extra request for the second lodash version; the repeated ^3.10.1 is not re-sent.
    expect(mocks.fetchVulnerabilities.mock.calls.map(([packages]) => Array.from(packages))).toEqual(
      [
        [
          ['lodash', '^3.10.1'],
          ['react', '^19.0.0'],
        ],
        [['lodash', '^4.17.21']],
      ]
    )
    expect(results.get(auditKey('lodash', '^3.10.1'))?.vulnerabilities[0].title).toBe('^3.10.1')
    expect(results.get(auditKey('lodash', '^4.17.21'))?.vulnerabilities[0].title).toBe('^4.17.21')
  })

  it('leaves out packages the endpoint reported nothing for', async () => {
    mocks.fetchVulnerabilities.mockResolvedValue(new Map())

    const results = await fetchVulnerabilitiesPerVersion([{ name: 'lodash', version: '^4.17.21' }])

    expect(results.size).toBe(0)
  })

  it('reports each failed registry with the declared versions it held, across rounds', async () => {
    // Round 1 (lodash@^3, @acme/x) loses its acme registry; round 2 (lodash@^4) loses npmjs.
    mocks.fetchVulnerabilities.mockImplementation(
      async (
        packages: Map<string, string>,
        { onFailure }: { onFailure: (failure: unknown) => void }
      ) => {
        if (packages.has('@acme/x')) {
          onFailure({ registry: 'https://npm.acme.example', packages: ['@acme/x'], message: '401' })
          return new Map([['lodash', advisoryFor('lodash', packages.get('lodash')!)]])
        }
        onFailure({ registry: 'https://registry.npmjs.org', packages: ['lodash'], message: 'down' })
        return new Map()
      }
    )
    const failures: unknown[] = []

    const results = await fetchVulnerabilitiesPerVersion(
      [
        { name: 'lodash', version: '^3.10.1' },
        { name: '@acme/x', version: '^1.0.0' },
        { name: 'lodash', version: '^4.17.21' },
      ],
      { onFailure: (failure) => failures.push(failure) }
    )

    expect(failures).toEqual([
      {
        registry: 'https://npm.acme.example',
        packages: [{ name: '@acme/x', version: '^1.0.0' }],
        message: '401',
      },
      {
        registry: 'https://registry.npmjs.org',
        packages: [{ name: 'lodash', version: '^4.17.21' }],
        message: 'down',
      },
    ])
    // The round that partly succeeded keeps what it got.
    expect(Array.from(results.keys())).toEqual(['lodash@^3.10.1'])
  })

  it('reports a registry once per reason, however many rounds it failed in', async () => {
    const specs = Array.from({ length: 40 }, (_, index) => `^1.0.${index}`)
    mocks.fetchVulnerabilities.mockImplementation(
      async (
        packages: Map<string, string>,
        { onFailure }: { onFailure: (failure: unknown) => void }
      ) => {
        // The first round answers last: the order of the names must not depend on that.
        if (packages.has('react')) await new Promise((resolve) => setTimeout(resolve, 5))
        const message = packages.get('lodash') === '^1.0.39' ? 'no answer within 10 s' : 'HTTP 500'
        onFailure({ registry: 'https://npm.acme.example', packages: [...packages.keys()], message })
        return new Map()
      }
    )
    const failures: AuditFailure[] = []

    await fetchVulnerabilitiesPerVersion(
      [
        { name: 'react', version: '^19.0.0' },
        ...specs.map((version) => ({ name: 'lodash', version })),
      ],
      { onFailure: (failure) => failures.push(failure) }
    )

    expect(mocks.fetchVulnerabilities).toHaveBeenCalledTimes(40)
    expect(failures).toEqual([
      {
        registry: 'https://npm.acme.example',
        message: 'HTTP 500',
        packages: [
          { name: 'react', version: '^19.0.0' },
          ...specs.slice(0, 39).map((version) => ({ name: 'lodash', version })),
        ],
      },
      {
        registry: 'https://npm.acme.example',
        message: 'no answer within 10 s',
        packages: [{ name: 'lodash', version: '^1.0.39' }],
      },
    ])
  })

  it('works without an onFailure callback when a registry fails', async () => {
    mocks.fetchVulnerabilities.mockImplementation(
      async (
        _packages: Map<string, string>,
        { onFailure }: { onFailure: (f: unknown) => void }
      ) => {
        onFailure({ registry: 'https://registry.npmjs.org', packages: ['lodash'], message: 'x' })
        return new Map()
      }
    )

    await expect(
      fetchVulnerabilitiesPerVersion([{ name: 'lodash', version: '^4.17.21' }])
    ).resolves.toEqual(new Map())
  })
})

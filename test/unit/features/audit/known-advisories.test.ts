import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type AskedAhead,
  type AuditFailure,
  fetchVulnerabilitiesPerVersion,
  KnownAdvisories,
} from '../../../../src/features/audit'
import {
  type AdvisoryEndpointOptions,
  advisoryEndpoint,
  type Hole,
} from '../../../helpers/advisory-endpoint'

/** One advisory for two release lines, with an id and a range for each, as npm has it. */
const VITE: Hole = {
  ghsa: 'GHSA-vite',
  severity: 'high',
  ranges: { 11: '>=8.2.0 <8.2.5', 12: '>=8.3.0 <8.3.7' },
}
const VITE_LOW: Hole = { ghsa: 'GHSA-low', severity: 'low', ranges: { 13: '<8.4.0' } }

describe('KnownAdvisories', () => {
  afterEach(() => vi.unstubAllGlobals())

  /** What is known after the first request, the one about the declared versions. */
  const audit = async (
    declared: Record<string, string>,
    holes: Record<string, Hole[]>,
    options?: AdvisoryEndpointOptions
  ) => {
    const { asked, fetch } = advisoryEndpoint(holes, options)
    vi.stubGlobal('fetch', fetch)
    const packages = Object.entries(declared).map(([name, version]) => ({ name, version }))
    const found = await fetchVulnerabilitiesPerVersion(packages)
    return { asked, known: new KnownAdvisories(packages, found) }
  }
  const titles = (known: KnownAdvisories, name: string, version: string) =>
    known.of(name, version)?.map(({ title }) => title)

  it('knows the declared versions, and nothing about any other', async () => {
    const { known } = await audit({ vite: '^8.2.4', fine: '1.0.0' }, { vite: [VITE] })
    expect(titles(known, 'vite', '^8.2.4')).toEqual(['GHSA-vite'])
    // The same version, however it is written.
    expect(titles(known, 'vite', '8.2.4')).toEqual(['GHSA-vite'])
    expect(known.of('fine', '^1.0.0')).toEqual([])
    // In the range of the first answer it would look clean.
    expect(known.of('vite', '8.3.6')).toBeUndefined()
    expect(known.of('vite', '9.0.0')).toBeUndefined()
    expect(known.of('stranger', '1.0.0')).toBeUndefined()
    expect(known.of('vite', 'workspace:*')).toBeUndefined()
  })

  it('learns about other versions in one request, the worst first', async () => {
    const { asked, known } = await audit(
      { vite: '^8.2.4', fine: '1.0.0' },
      { vite: [VITE_LOW, VITE] }
    )
    await known.ask([
      { name: 'vite', versions: ['8.3.6', '8.4.6'] },
      { name: 'vite', versions: ['8.4.6', '8.2.4'] },
      { name: 'fine', versions: ['1.5.0', 'latest'] },
      { name: 'stranger', versions: ['1.0.0'] },
    ])
    expect(titles(known, 'vite', '8.3.6')).toEqual(['GHSA-vite', 'GHSA-low'])
    expect(known.of('vite', '8.4.6')).toEqual([])
    expect(known.of('fine', '1.5.0')).toEqual([])
    expect(known.of('vite', '8.3.5')).toBeUndefined()
    expect(asked).toHaveLength(2)
    expect(Object.keys(asked[1])).toEqual(['vite', 'fine'])
    expect(asked[1].fine).toEqual(['1.5.0'])
  })

  it('looks at the advisories once for each version, until there is more to know', async () => {
    const { known } = await audit({ vite: '^8.2.4' }, { vite: [VITE] })
    await known.ask([{ name: 'vite', versions: ['8.3.6'] }])
    const first = known.of('vite', '8.3.6')
    expect(known.of('vite', '8.3.6')).toBe(first)
    // Another release line brings a wider range, and it counts for the versions looked at before.
    await known.ask([{ name: 'vite', versions: ['8.3.5'] }])
    expect(known.of('vite', '8.3.6')).toEqual(first)
    expect(known.of('vite', '8.3.6')).not.toBe(first)
  })

  it('keeps every affected range of an advisory, once', async () => {
    const { known } = await audit({ vite: '^8.2.4' }, { vite: [VITE] })
    await known.ask([{ name: 'vite', versions: ['8.3.6'] }])
    const ranges = '>=8.2.0 <8.2.5 || >=8.3.0 <8.3.7'
    expect(known.of('vite', '^8.2.4')?.[0].vulnerable_versions).toBe(ranges)
    await known.ask([{ name: 'vite', versions: ['8.3.5'] }])
    expect(known.of('vite', '8.3.5')?.[0].vulnerable_versions).toBe(ranges)
  })

  describe('with what was asked ahead', () => {
    const questions = [
      { name: 'vite', versions: ['8.3.6'] },
      { name: 'fine', versions: ['1.5.0'] },
    ]
    const vite = (id: number) => ({
      name: 'vite',
      vulnerabilities: [
        {
          id,
          url: 'https://github.com/advisories/GHSA-vite',
          title: 'GHSA-vite',
          severity: 'high' as const,
          vulnerable_versions: '>=8.2.0 <8.4.0',
        },
      ],
    })
    const answering = (answers: Record<string, unknown>) =>
      ({ answer: async (name: string) => answers[name] }) as unknown as AskedAhead

    it('takes the answers that are there and asks about the rest', async () => {
      const { asked, known } = await audit({ vite: '^8.2.4', fine: '1.0.0' }, { vite: [VITE] })
      // 11 is the id npm has for the advisory of the declared version.
      const sent = await known.ask(questions, undefined, {
        ahead: answering({ vite: { found: vite(11) } }),
      })

      expect(titles(known, 'vite', '8.3.6')).toEqual(['GHSA-vite'])
      expect(known.of('fine', '1.5.0')).toEqual([])
      expect(asked.at(-1)).toEqual({ fine: ['1.5.0'] })
      // What had to be known, not only what was left to ask.
      expect([...sent.keys()]).toEqual(['vite', 'fine'])
    })

    it('takes none of them when one says nothing about the declared versions', async () => {
      const { asked, known } = await audit({ vite: '^8.2.4', fine: '1.0.0' }, { vite: [VITE] })

      await known.ask(questions, undefined, {
        ahead: answering({ vite: { found: undefined }, fine: { found: undefined } }),
      })

      expect(Object.keys(asked.at(-1)!)).toEqual(['vite', 'fine'])
    })
  })

  it('says what it would ask, without taking it for known', async () => {
    const { asked, known } = await audit({ vite: '^8.2.4' }, { vite: [VITE] })
    const questions = [{ name: 'vite', versions: ['8.3.6', '8.4.6'] }]

    const question = known.question(questions)

    expect(asked).toHaveLength(1)
    expect(known.of('vite', '8.3.6')).toBeUndefined()
    await known.ask(questions)
    expect(Object.fromEntries(question)).toEqual(asked[1])
  })

  it('asks for nothing it knows already', async () => {
    const { asked, known } = await audit({ vite: '^8.2.4' }, { vite: [VITE] })
    await known.ask([{ name: 'vite', versions: ['8.2.4', '^8.2.4'] }])
    await known.ask([])
    expect(asked).toHaveLength(1)
    await known.ask([{ name: 'vite', versions: ['8.4.6'] }])
    await known.ask([{ name: 'vite', versions: ['8.4.6'] }])
    expect(asked).toHaveLength(2)
  })

  it.each<[string, AdvisoryEndpointOptions]>([
    ['the first version', { looksAt: ([first]) => [first] }],
    ['the last version', { looksAt: (versions) => versions.slice(-1) }],
    ['none', { status: (request) => (request === 0 ? 200 : 500) }],
  ])('stays without an answer when the registry looks at %s', async (_, options) => {
    const { known } = await audit({ vite: '^8.2.4', fine: '1.0.0' }, { vite: [VITE] }, options)
    const failures: AuditFailure[] = []
    await known.ask(
      [
        { name: 'vite', versions: ['8.3.6', '8.4.6'] },
        { name: 'fine', versions: ['1.5.0'] },
      ],
      (failure) => failures.push(failure)
    )
    expect(known.of('vite', '8.3.6')).toBeUndefined()
    expect(known.of('fine', '1.5.0')).toBeUndefined()
    // What the first request said still counts.
    expect(titles(known, 'vite', '^8.2.4')).toEqual(['GHSA-vite'])
    expect(failures).toEqual([
      {
        registry: 'https://registry.npmjs.org',
        packages: [
          { name: 'vite', version: '8.3.6' },
          { name: 'vite', version: '8.4.6' },
          { name: 'fine', version: '1.5.0' },
        ],
        message: expect.any(String),
      },
    ])
  })

  it('stays without an answer when nobody listens for the failure', async () => {
    const down = { status: (request: number) => (request === 0 ? 200 : 500) }
    const { known } = await audit({ fine: '1.0.0' }, {}, down)
    await known.ask([{ name: 'fine', versions: ['1.5.0'] }])
    expect(known.of('fine', '1.5.0')).toBeUndefined()
  })

  it('is empty without anything declared', () => {
    expect(new KnownAdvisories().of('vite', '1.0.0')).toBeUndefined()
    const known = new KnownAdvisories([{ name: 'vite', version: 'latest' }])
    expect(known.of('vite', 'latest')).toBeUndefined()
  })
})

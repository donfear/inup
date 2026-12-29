import { afterEach, describe, expect, it } from 'vitest'
import {
  type LabPackage,
  type LabRegistry,
  type Network,
  startRegistry,
} from '../../lab/registry.mts'

const PACKAGES: LabPackage[] = [
  {
    name: '@acme/tool',
    releases: [{ version: '1.0.0' }, { version: '1.10.0', ageDays: 1 }, { version: '1.9.0' }],
    advisories: [{ title: 'Bad', severity: 'high', vulnerable: '<1.9.0' }],
    notes: { '1.9.0': 'Fixed' },
  },
  { name: 'gone', releases: [{ version: '1.0.0' }], fault: 'missing' },
  { name: 'broken', releases: [{ version: '1.0.0' }], fault: 'error' },
]

let registry: LabRegistry | undefined
async function start(network?: Network) {
  registry = await startRegistry(PACKAGES, network)
  const { origin } = registry
  return (path: string, init?: RequestInit) => fetch(`${origin}/${path}`, init)
}
afterEach(async () => {
  await registry?.close()
  registry = undefined
})

describe('the lab registry', () => {
  it('answers a lookup like npm, and 304 when nothing changed', async () => {
    const get = await start()
    const answer = await get('@acme%2ftool')
    const body = await answer.json()
    expect(body['dist-tags'].latest).toBe('1.10.0')
    expect(Object.keys(body.versions)).toEqual(['1.0.0', '1.10.0', '1.9.0'])
    expect(Date.now() - Date.parse(body.time['1.10.0'])).toBeLessThan(2 * 86_400_000)

    const etag = answer.headers.get('etag') ?? ''
    expect((await get('@acme%2ftool', { headers: { 'if-none-match': etag } })).status).toBe(304)
    expect(registry?.requests.map((one) => one.status)).toEqual([200, 304])
    expect(registry?.pending()).toBe(0)
  })

  it('has the tags and the peer ranges it is given', async () => {
    const peerDependencies = { host: '^1.0.0' }
    registry = await startRegistry([
      {
        name: 'tagged',
        releases: [{ version: '1.0.0', peerDependencies }, { version: '2.0.0' }],
        tags: { latest: '1.0.0', next: '2.0.0' },
      },
    ])
    const body = await (await fetch(`${registry.origin}/tagged`)).json()
    expect(body['dist-tags']).toEqual({ latest: '1.0.0', next: '2.0.0' })
    expect(body.version).toBe('1.0.0')
    expect(body.versions['1.0.0'].peerDependencies).toEqual(peerDependencies)
    expect(body.versions['2.0.0'].peerDependencies).toBeUndefined()
  })

  it('fails the lookups it is told to fail', async () => {
    const get = await start()
    expect((await get('gone')).status).toBe(404)
    expect((await get('never-heard-of')).status).toBe(404)
    expect((await get('broken')).status).toBe(500)
  })

  it('reports advisories only for versions they are about', async () => {
    const get = await start()
    const audit = async (version: string) => {
      const body = JSON.stringify({ '@acme/tool': [version] })
      return (await get('-/npm/v1/security/advisories/bulk', { method: 'POST', body })).json()
    }
    expect(Object.keys(await audit('1.0.0'))).toEqual(['@acme/tool'])
    expect(await audit('1.10.0')).toEqual({})
  })

  it('stands in for GitHub', async () => {
    const get = await start()
    const releases = '__host/api.github.com/repos/lab/acme-tool/releases'
    expect(await (await get(`${releases}/tags/v1.9.0`)).json()).toMatchObject({ body: 'Fixed' })
    expect((await get(`${releases}/tags/v1.0.0`)).status).toBe(404)
  })

  it('drops every connection when the network is down', async () => {
    const get = await start('down')
    await expect(get('gone')).rejects.toThrow('fetch failed')
  })
})

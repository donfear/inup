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

  it('leaves out the times and the descriptions for who asks for the short form, as npm does', async () => {
    const get = await start()
    const accept = 'application/vnd.npm.install-v1+json'
    const short = await (await get('@acme%2ftool', { headers: { accept } })).json()
    expect(Object.keys(short)).toEqual(['name', 'dist-tags', 'modified', 'versions'])
    expect(Object.keys(short.versions['1.0.0'])).toEqual(['name', 'version', 'dist'])
    const full = await (await get('@acme%2ftool')).text()
    expect(full.length).toBeGreaterThan(JSON.stringify(short).length * 1.5)
    // The last change, which is never older than a version.
    const { time } = JSON.parse(full)
    expect([short.modified, time.modified]).toEqual([time['1.10.0'], time['1.10.0']])
    expect(time.created).toBe(time['1.0.0'])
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

  it('says in the abbreviated document when the package last changed, and no times', async () => {
    const get = await start()
    const accept = 'application/vnd.npm.install-v1+json'
    const short = await (await get('@acme%2ftool', { headers: { accept } })).json()
    const full = await (await get('@acme%2ftool')).json()
    expect(short.time).toBeUndefined()
    expect(short.modified).toBe(full.time['1.10.0'])
    expect(full.time.modified).toBe(short.modified)
    expect(full.time.created).toBe(full.time['1.0.0'])
    expect(Object.keys(short.versions)).toEqual(Object.keys(full.versions))
    expect(short['dist-tags']).toEqual(full['dist-tags'])
  })

  it('answers a range with the end of the document, uncompressed, under its ETag', async () => {
    const get = await start()
    const whole = await get('@acme%2ftool')
    const text = await whole.text()
    const part = await get('@acme%2ftool', {
      headers: { range: 'bytes=-20', 'accept-encoding': 'gzip' },
    })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(
      `bytes ${text.length - 20}-${text.length - 1}/${text.length}`
    )
    expect(part.headers.get('content-encoding')).toBeNull()
    expect(part.headers.get('etag')).toBe(whole.headers.get('etag'))
    expect(await part.text()).toBe(text.slice(-20))
    // More than there is: all of it.
    const all = await get('@acme%2ftool', { headers: { range: 'bytes=-1000000' } })
    expect(all.headers.get('content-range')).toBe(`bytes 0-${text.length - 1}/${text.length}`)
    expect(registry?.requests.map((one) => one.status)).toEqual([200, 206, 206])
  })

  it('sends the whole document to a range when the network has no ranges', async () => {
    const get = await start('no-ranges')
    const answer = await get('@acme%2ftool', { headers: { range: 'bytes=-20' } })
    expect(answer.status).toBe(200)
    expect((await answer.json()).time).toBeDefined()
  })

  it("stands in for npm's registry and Yarn's", async () => {
    const get = await start()
    for (const host of ['registry.npmjs.org', 'registry.yarnpkg.com']) {
      expect((await get(`__host/${host}/@acme%2ftool`)).status).toBe(200)
    }
    const body = JSON.stringify({ '@acme/tool': ['1.0.0'] })
    const audit = await get('__host/registry.npmjs.org/-/npm/v1/security/advisories/bulk', {
      method: 'POST',
      body,
    })
    expect(Object.keys(await audit.json())).toEqual(['@acme/tool'])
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

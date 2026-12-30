import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fetchVulnerabilities: vi.fn(),
  registries: new Map<string, string>(),
}))

vi.mock('../../../../src/features/audit/vulnerability-checker', () => ({
  fetchVulnerabilities: mocks.fetchVulnerabilities,
}))

vi.mock('../../../../src/shared/registry/registry-config', () => ({
  registryTargetFor: (name: string) => {
    const origin = mocks.registries.get(name)
    return origin ? { origin, pathPrefix: '', authHeader: undefined } : null
  },
}))

import { AskedAhead } from '../../../../src/features/audit'
import { readKept, setEtagCacheRoot, writeKept } from '../../../../src/shared/http/etag-store'

const root = mkdtempSync(join(tmpdir(), 'inup-asked-'))
const NPM = 'https://registry.example'
/** The registry as an entry has it. */
const KEPT = createHash('sha256').update(NPM).digest('hex')
const declared = (...names: string[]) => names.map((name) => ({ name, version: '^1.0.0' }))

/** The questions that went out, as plain objects. */
const sent = () =>
  mocks.fetchVulnerabilities.mock.calls.map(([question]) => Object.fromEntries(question))

/** A run that remembers these questions, and a later one that recalls them. */
const later = (
  questions: Record<string, string[]>[],
  names = questions.flatMap((question) => Object.keys(question))
) => {
  new AskedAhead('here').remember(questions.map((one) => new Map(Object.entries(one))))
  const ahead = new AskedAhead('here')
  ahead.recall(declared(...names))
  return ahead
}

beforeEach(() => {
  rmSync(root, { recursive: true, force: true })
  setEtagCacheRoot(root)
  mocks.registries = new Map([
    ['vite', NPM],
    ['ws', NPM],
  ])
  mocks.fetchVulnerabilities.mockReset().mockResolvedValue(new Map())
})

afterAll(() => {
  setEtagCacheRoot(null)
  rmSync(root, { recursive: true, force: true })
})

describe('AskedAhead', () => {
  it('asks nothing in a project it does not remember', () => {
    new AskedAhead('here').recall(declared('vite'))
    expect(sent()).toEqual([])
  })

  it('asks again what was asked, one request for each time', () => {
    later([{ vite: ['8.4.6', '8.3.6'] }, { ws: ['8.0.0'] }])
    expect(sent()).toEqual([{ vite: ['8.4.6', '8.3.6'] }, { ws: ['8.0.0'] }])
  })

  it('keeps each project to itself', () => {
    new AskedAhead('here').remember([new Map([['vite', ['8.4.6']]])])
    new AskedAhead('there').recall(declared('vite'))
    expect(sent()).toEqual([])
  })

  it('leaves out what the project no longer declares', () => {
    later([{ vite: ['8.4.6'], ws: ['8.0.0'] }], ['ws'])
    expect(sent()).toEqual([{ ws: ['8.0.0'] }])
  })

  it('leaves out what now comes from another registry, or from none', () => {
    new AskedAhead('here').remember([
      new Map([
        ['vite', ['8.4.6']],
        ['ws', ['8.0.0']],
      ]),
    ])
    mocks.registries = new Map([['vite', 'https://private.example']])
    new AskedAhead('here').recall(declared('vite', 'ws'))
    expect(sent()).toEqual([])
  })

  it('does not remember what has no registry', () => {
    mocks.registries.delete('ws')
    new AskedAhead('here').remember([new Map([['ws', ['8.0.0']]])])
    mocks.registries.set('ws', NPM)
    new AskedAhead('here').recall(declared('ws'))
    expect(sent()).toEqual([])
  })

  it.each([
    ['not an object', 'nothing'],
    ['without rounds', {}],
    ['with a round that is no list', { rounds: [{}] }],
    ['with something in a round that is no question', { rounds: [['vite']] }],
    ['with a name that is no text', { rounds: [[[1, KEPT, ['8.4.6']]]] }],
    ['with a registry that is no text', { rounds: [[['vite', 1, ['8.4.6']]]] }],
    ['with no versions', { rounds: [[['vite', KEPT, []]]] }],
    ['with a range for a version', { rounds: [[['vite', KEPT, ['^8.4.6']]]] }],
    ['with a number for a version', { rounds: [[['vite', KEPT, [8]]]] }],
  ])('reads nothing out of an entry %s', (_, entry) => {
    writeKept('asked:here', entry)
    new AskedAhead('here').recall(declared('vite'))
    expect(sent()).toEqual([])
  })

  it('reads an entry that is as it writes them', () => {
    writeKept('asked:here', { rounds: [[['vite', KEPT, ['8.4.6']]]] })
    new AskedAhead('here').recall(declared('vite'))
    expect(sent()).toEqual([{ vite: ['8.4.6'] }])
  })

  it('keeps no address of a registry', () => {
    new AskedAhead('here').remember([new Map([['vite', ['8.4.6']]])])
    expect(JSON.stringify(readKept('asked:here'))).not.toContain('registry.example')
  })

  it('has every request of a run in one place, its own and those recalled', () => {
    const ahead = later([{ vite: ['8.4.6'] }])

    ahead.send(new Map([['ws', ['8.0.0']]]))
    ahead.send(new Map())

    expect(sent()).toEqual([{ vite: ['8.4.6'] }, { ws: ['8.0.0'] }])
    for (const [, { requests }] of mocks.fetchVulnerabilities.mock.calls) {
      expect(requests).toBe(ahead.requests)
    }
  })

  it('lets a run go on when asking ahead goes wrong, in any way', async () => {
    const ahead = new AskedAhead('here')
    mocks.fetchVulnerabilities.mockRejectedValue(new Error('made up'))

    expect(() =>
      ahead.optionally(() => {
        throw new Error('made up')
      })
    ).not.toThrow()
    ahead.send(new Map([['vite', ['8.4.6']]]))
    // A rejection that nobody takes would fail this test run.
    await new Promise((resolve) => setImmediate(resolve))
  })

  it('hangs up on what nobody waited for', () => {
    const ahead = later([{ vite: ['8.4.6'] }])
    const [, { signal }] = mocks.fetchVulnerabilities.mock.calls[0]
    expect(signal.aborted).toBe(false)
    ahead.stop()
    expect(signal.aborted).toBe(true)
  })
})

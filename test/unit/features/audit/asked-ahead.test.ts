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
import { setEtagCacheRoot, writeKept } from '../../../../src/shared/http/etag-store'

const root = mkdtempSync(join(tmpdir(), 'inup-asked-'))
const NPM = 'https://registry.example'
const declared = (...names: string[]) => names.map((name) => ({ name, version: '^1.0.0' }))
const found = (name: string) => ({ name, vulnerabilities: [] })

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
    ['with a name that is no text', { rounds: [[[1, NPM, ['8.4.6']]]] }],
    ['with a registry that is no text', { rounds: [[['vite', 1, ['8.4.6']]]] }],
    ['with no versions', { rounds: [[['vite', NPM, []]]] }],
    ['with a range for a version', { rounds: [[['vite', NPM, ['^8.4.6']]]] }],
    ['with a number for a version', { rounds: [[['vite', NPM, [8]]]] }],
  ])('reads nothing out of an entry %s', (_, entry) => {
    writeKept('asked:here', entry)
    new AskedAhead('here').recall(declared('vite'))
    expect(sent()).toEqual([])
  })

  it('sends nothing twice about the same versions of a package', () => {
    const ahead = later([{ vite: ['8.4.6'] }])

    ahead.send(new Map([['vite', ['8.4.6']]]))
    ahead.send(
      new Map([
        ['vite', ['8.4.6']],
        ['ws', ['8.0.0']],
      ])
    )
    ahead.send(new Map([['vite', ['8.3.6']]]))

    expect(sent()).toEqual([{ vite: ['8.4.6'] }, { ws: ['8.0.0'] }, { vite: ['8.3.6'] }])
  })

  describe('its answer', () => {
    it('is what the registry said to exactly this question', async () => {
      mocks.fetchVulnerabilities.mockResolvedValue(new Map([['vite', found('vite')]]))
      const ahead = later([{ vite: ['8.4.6'], ws: ['8.0.0'] }])

      expect(await ahead.answer('vite', ['8.4.6'])).toEqual({ found: found('vite') })
      // Nothing known against it is an answer too.
      expect(await ahead.answer('ws', ['8.0.0'])).toEqual({ found: undefined })
    })

    it.each([
      ['of another version', ['8.4.7']],
      ['of one version more', ['8.4.6', '8.3.6', '8.0.0']],
      ['of the same versions in another order', ['8.3.6', '8.4.6']],
    ])('is none to a question %s', async (_, versions) => {
      const ahead = later([{ vite: ['8.4.6', '8.3.6'] }])
      expect(await ahead.answer('vite', versions)).toBeUndefined()
    })

    it('is none about a package it did not ask about', async () => {
      const ahead = later([{ vite: ['8.4.6'] }])
      expect(await ahead.answer('ws', ['8.0.0'])).toBeUndefined()
    })

    it('is none when the registry did not answer', async () => {
      mocks.fetchVulnerabilities.mockImplementation(async (_, { onFailure }) => {
        onFailure({ registry: NPM, packages: ['vite'], message: '503' })
        return new Map()
      })
      const ahead = later([{ vite: ['8.4.6'] }])
      expect(await ahead.answer('vite', ['8.4.6'])).toBeUndefined()
    })
  })

  it('hangs up on what nobody waited for', () => {
    const ahead = later([{ vite: ['8.4.6'] }])
    const [, { signal }] = mocks.fetchVulnerabilities.mock.calls[0]
    expect(signal.aborted).toBe(false)
    ahead.stop()
    expect(signal.aborted).toBe(true)
  })
})

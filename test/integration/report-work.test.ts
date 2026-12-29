import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * How much work a `--json` run does for a package with a known vulnerability and a long list of
 * newer versions, declared in several members. No clock: what is counted is how often the run
 * reads the same thing. Real scan, detector, offers and audit; only the registry and the advisory
 * endpoint are stubbed.
 */

// What the registry says is the latest.
const TAG = vi.hoisted(() => '1.59.0')

const count = vi.hoisted(() => ({
  listsBuilt: 0,
  breaking: 0,
  prerelease: 0,
  validRange: [] as string[],
  advisoryRanges: [] as string[],
  rangeChecksOfOne: [] as string[],
  workspaceFileRead: 0,
  lookedAround: [] as string[],
  fixesLookedFor: 0,
  comparedWithTag: [] as string[],
}))

const mocks = vi.hoisted(() => ({ fetchPackageVersions: vi.fn() }))

vi.mock('semver', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>()
  const real = actual.default ?? actual
  const counted = {
    ...real,
    gt: (version: unknown, other: unknown, ...rest: unknown[]) => {
      if (other === TAG) count.comparedWithTag.push(String(version))
      return real.gt(version, other, ...rest)
    },
    prerelease: (...args: unknown[]) => {
      count.prerelease++
      return real.prerelease(...args)
    },
    validRange: (range: string, ...rest: unknown[]) => {
      count.validRange.push(range)
      return real.validRange(range, ...rest)
    },
    // With options it is inup holding a version against an advisory. The stand-in for the
    // advisory endpoint asks without.
    satisfies: (version: unknown, range: string, options?: unknown) => {
      if (options) count.advisoryRanges.push(range)
      return real.satisfies(version, range, options)
    },
    Range: class extends real.Range {
      constructor(range: string, options?: { includePrerelease?: boolean }) {
        super(range, options)
        if (options?.includePrerelease) count.advisoryRanges.push(range)
      }
    },
  }
  return { ...counted, default: counted }
})

vi.mock('../../src/shared/versions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/versions')>()
  return {
    ...actual,
    isBreakingUpdate: (...args: Parameters<typeof actual.isBreakingUpdate>) => {
      count.breaking++
      return actual.isBreakingUpdate(...args)
    },
    findRangeTargetVersion: (...args: Parameters<typeof actual.findRangeTargetVersion>) => {
      if (args[1].length === 1) count.rangeChecksOfOne.push(args[1][0])
      return actual.findRangeTargetVersion(...args)
    },
  }
})

vi.mock('../../src/shared/pnpm-catalogs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/pnpm-catalogs')>()
  return {
    ...actual,
    parseYaml: (...args: Parameters<typeof actual.parseYaml>) => {
      // Only the search for workspaces asks for merge keys.
      if (args[1]?.merge) count.workspaceFileRead++
      return actual.parseYaml(...args)
    },
  }
})

vi.mock('../../src/shared/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/workspace')>()
  return {
    ...actual,
    findWorkspacesAround: (...args: Parameters<typeof actual.findWorkspacesAround>) => {
      count.lookedAround.push(args[0])
      return actual.findWorkspacesAround(...args)
    },
  }
})

vi.mock('../../src/features/audit/held-fix', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/features/audit/held-fix')>()
  return {
    ...actual,
    findHeldFixes: (...args: Parameters<typeof actual.findHeldFixes>) => {
      count.fixesLookedFor++
      return actual.findHeldFixes(...args)
    },
  }
})

vi.mock('../../src/shared/offers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/offers')>()
  return {
    ...actual,
    selectOffers: (...args: Parameters<typeof actual.selectOffers>) => {
      const offers = actual.selectOffers(...args)
      return {
        ...offers,
        newerVersions: () => {
          count.listsBuilt++
          return offers.newerVersions()
        },
      }
    },
  }
})

vi.mock('../../src/shared/registry/npm-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/shared/registry/npm-registry')>()
  const { collectedFetch } = await import('../helpers/registry-fetch')
  return { ...actual, startPackageVersionFetch: collectedFetch(mocks.fetchPackageVersions) }
})

vi.mock('../../src/shared/registry/version-checker', () => ({
  checkForUpdateAsync: vi.fn(async () => null),
}))

import { advisoryEndpoint } from '../helpers/advisory-endpoint'

const NEWER = 60
// Newest first. The `latest` tag is on the highest one below 2.0.0, so that everything above it is
// not offered, and a fix is looked for there.
const stable = (major: number) =>
  Array.from({ length: NEWER }, (_, i) => `${major}.${NEWER - 1 - i}.0`)
const VERSIONS = [...stable(2), ...stable(1)]
// One hole that everything on offer has, and everything up to 2.5.0, and one that nothing fixes
// below 2.50.0.
const RANGES = ['<2.5.0', '<2.50.0']
const HOLES = {
  vuln: RANGES.map((range, i) => ({ ghsa: `G${i}`, severity: 'high', ranges: { [i]: range } })),
}

let dir: string
let printed: string

function writeJson(path: string, value: unknown) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/** Three members that declare the same package the same way. */
function createProject(config?: object) {
  dir = mkdtempSync(join(tmpdir(), 'inup-work-'))
  writeJson(join(dir, 'package.json'), { name: 'root', private: true, workspaces: ['members/*'] })
  for (const member of ['a', 'b', 'c']) {
    mkdirSync(join(dir, 'members', member), { recursive: true })
    writeJson(join(dir, 'members', member, 'package.json'), {
      name: member,
      dependencies: { vuln: '^1.0.0' },
    })
  }
  if (config) writeJson(join(dir, 'inup.config.json'), config)
}

async function report(options: { audit?: false } = {}) {
  // A fresh run, as a process is: nothing read by the test before this one is kept.
  vi.resetModules()
  const { runCli } = await import('../../src/cli')
  const log = vi.spyOn(console, 'log').mockImplementation((text) => {
    printed += `${text}\n`
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await runCli({
    dir,
    exclude: '',
    maxDepth: '10',
    native: false,
    packages: [],
    json: true,
    ...options,
  } as any)
  log.mockRestore()
  return JSON.parse(printed)
}

const perValue = (all: string[]) =>
  Math.max(...[...new Set(all)].map((value) => all.filter((one) => one === value).length))

describe('the work of a --json run', () => {
  let tag: string

  beforeEach(() => {
    printed = ''
    tag = TAG
    Object.assign(count, {
      listsBuilt: 0,
      breaking: 0,
      prerelease: 0,
      validRange: [],
      advisoryRanges: [],
      rangeChecksOfOne: [],
      workspaceFileRead: 0,
      lookedAround: [],
      fixesLookedFor: 0,
      comparedWithTag: [],
    })
    mocks.fetchPackageVersions.mockImplementation(async (names: string[], opts: any) => {
      for (const packageName of names) {
        opts.onPackageReady?.({
          packageName,
          data: { latestVersion: VERSIONS[0], latestTag: tag, allVersions: VERSIONS },
        })
      }
    })
    vi.stubGlobal('fetch', advisoryEndpoint(HOLES).fetch)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    rmSync(dir, { recursive: true, force: true })
  })

  it('finds the fix that is not offered, for every member', async () => {
    createProject()
    const { outdated } = await report()

    expect(outdated).toHaveLength(3)
    for (const { vulnerability } of outdated) {
      expect(vulnerability.notOfferedFix).toMatchObject({ version: '2.50.0', clears: 2 })
    }
  })

  it('builds the list of newer versions once for a package and its range', async () => {
    createProject()
    await report()

    expect(count.listsBuilt).toBe(1)
  })

  it('compares no version for ignoreMajor when the config names no such package', async () => {
    createProject({ ignoreMajor: ['another'] })
    await report()

    expect(count.breaking).toBe(0)
  })

  // With a new major on offer: that is when `ignoreMajor` is asked about it.
  it('looks at the name before it compares a new major for ignoreMajor', async () => {
    tag = '2.59.0'
    createProject({ ignoreMajor: ['another'] })
    const { outdated } = await report()

    expect(outdated[0]).toMatchObject({ latest: '2.59.0' })
    expect(count.breaking).toBe(0)
  })

  // Which are above the tag is known from the start: saying why needs no second look.
  it('does not compare each newer version with the latest tag to say why it is not offered', async () => {
    createProject()
    const { outdated } = await report()

    // The list was built, or this says nothing.
    expect(outdated[0].vulnerability.notOfferedFix).toBeDefined()
    expect(count.comparedWithTag).not.toContain('2.0.0')
  })

  it('still marks what ignoreMajor holds back', async () => {
    createProject({ ignoreMajor: ['vuln'] })
    const { outdated } = await report()

    expect(
      outdated[0].vulnerability.ignoredFix ?? outdated[0].vulnerability.notOfferedFix
    ).toMatchObject({ version: '2.50.0', majorIgnored: true })
    expect(count.breaking).toBeGreaterThan(0)
  })

  it('does not parse each newer version to learn that it is stable', async () => {
    createProject()
    await report()

    expect(count.prerelease).toBeLessThan(NEWER / 2)
  })

  it('works out the version to audit once for each range', async () => {
    createProject()
    await report()

    // Asked at all, or this says nothing.
    expect(count.validRange).toContain('^1.0.0')
    expect(perValue(count.validRange.filter((range) => !RANGES.includes(range)))).toBe(1)
  })

  it('reads the range of an advisory once', async () => {
    createProject()
    await report()

    for (const range of RANGES) {
      expect(count.advisoryRanges.filter((one) => one === range)).toHaveLength(1)
    }
  })

  it('looks for the fixes only to say them, not also to learn what to ask', async () => {
    createProject()
    await report()

    expect(count.fixesLookedFor).toBe(3)
  })

  // Once in each of the three members.
  it('asks only once whether the declared range reaches a version, each time it looks', async () => {
    createProject()
    await report()

    expect(count.rangeChecksOfOne.length).toBeGreaterThan(0)
    expect(perValue(count.rangeChecksOfOne)).toBeLessThanOrEqual(3)
  })

  it('works out no version to audit with --no-audit', async () => {
    createProject()
    await report({ audit: false })

    expect(count.validRange).not.toContain('^1.0.0')
  })

  it('parses a pnpm-workspace.yaml once for all that look for it', async () => {
    createProject()
    writeFileSync(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - members/*\n')
    await report()

    expect(count.workspaceFileRead).toBe(1)
  })

  it('looks once for the workspaces around the members that lie next to each other', async () => {
    createProject()
    await report()

    const members = count.lookedAround.filter((folder) => folder.includes(`${sep}members${sep}`))
    expect(members).toHaveLength(1)
  })
})

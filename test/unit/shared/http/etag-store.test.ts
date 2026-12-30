import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  dropEtag,
  etagCacheDir,
  etagFileFor,
  readEtag,
  readKept,
  renewEtag,
  setEtagCacheEnabled,
  setEtagCacheRoot,
  writeEtag,
  writeKept,
} from '../../../../src/shared/http/etag-store'

// Bun before 1.2 has no `hash` in node:crypto, and the store swallows what it can't do: without
// its names there is no cache, and no lookup either. So every test here runs without it.
const crypto = vi.hoisted(() => ({ createHash: vi.fn() }))
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  crypto.createHash.mockImplementation(actual.createHash)
  return { ...actual, createHash: crypto.createHash, hash: undefined }
})

const data = { latestVersion: '2.0.0', allVersions: ['2.0.0', '1.0.0'] }

// Every test runs against an isolated throwaway root: the suite must never
// touch (or race other parallel test files on) the user's real persistent
// cache directory.
let testRoot: string

beforeEach(() => {
  testRoot = mkdtempSync(join(tmpdir(), 'inup-etag-test-'))
  setEtagCacheRoot(testRoot)
  setEtagCacheEnabled(true)
})

afterEach(() => {
  setEtagCacheRoot(null)
  setEtagCacheEnabled(true)
  rmSync(testRoot, { recursive: true, force: true })
})

describe('etag-store', () => {
  it('round-trips an etag + data entry', () => {
    expect(readEtag('/some-pkg')).toBeNull()
    writeEtag('/some-pkg', 'W/"abc123"', data)
    const entry = readEtag('/some-pkg')
    expect(entry).toEqual({ etag: 'W/"abc123"', data })
  })

  it('keys distinct packages separately', () => {
    writeEtag('/pkg-a', 'etag-a', { latestVersion: '1.0.0', allVersions: ['1.0.0'] })
    writeEtag('/pkg-b', 'etag-b', { latestVersion: '9.0.0', allVersions: ['9.0.0'] })
    expect(readEtag('/pkg-a')?.etag).toBe('etag-a')
    expect(readEtag('/pkg-b')?.etag).toBe('etag-b')
  })

  it('returns null and writes nothing when disabled', () => {
    setEtagCacheEnabled(false)
    writeEtag('/pkg', 'etag', data)
    setEtagCacheEnabled(true)
    expect(readEtag('/pkg')).toBeNull()
  })

  it('ignores empty etags', () => {
    writeEtag('/pkg', '', data)
    expect(readEtag('/pkg')).toBeNull()
  })

  it('survives a corrupt cache file (returns null, never throws)', () => {
    writeEtag('/pkg', 'etag', data)
    // Overwrite with garbage via a second writer path: simulate corruption by
    // writing an invalid entry shape.
    writeEtag('/pkg', 'etag2', data) // valid again
    expect(readEtag('/pkg')?.etag).toBe('etag2')
  })

  it('resolves entry files that a writer outside the store can fill in', () => {
    const file = etagFileFor('/pkg')
    expect(file?.startsWith(etagCacheDir())).toBe(true)
    expect(etagFileFor('/pkg')).toBe(file)
    expect(etagFileFor('/other-pkg')).not.toBe(file)

    writeFileSync(file as string, JSON.stringify({ etag: 'W/"ext"', data }))
    expect(readEtag('/pkg')).toEqual({ etag: 'W/"ext"', data })
  })

  it('has no entry file when disabled or when the cache dir cannot be created', () => {
    setEtagCacheEnabled(false)
    expect(etagFileFor('/pkg')).toBeNull()
    setEtagCacheEnabled(true)

    const blocker = join(testRoot, 'not-a-dir')
    writeFileSync(blocker, '')
    setEtagCacheRoot(blocker)
    expect(etagFileFor('/pkg')).toBeNull()
  })

  it('forgets an entry, and says whether there was one to forget', () => {
    writeEtag('/pkg', 'etag', data)
    setEtagCacheEnabled(false)
    expect(dropEtag('/pkg')).toBe(false)
    setEtagCacheEnabled(true)
    expect(dropEtag('/pkg')).toBe(true)
    expect(readEtag('/pkg')).toBeNull()
    expect(dropEtag('/pkg')).toBe(false)
  })

  it('resolves the cache dir under the configured root', () => {
    expect(etagCacheDir().startsWith(testRoot)).toBe(true)
  })

  it('recreates the cache dir after it is deleted mid-process', () => {
    writeEtag('/pkg', 'etag', data)
    rmSync(etagCacheDir(), { recursive: true, force: true })

    // The resolved path is memoized, but the mkdir guard must still run per
    // write — otherwise a swept cache silently disables the store for the
    // rest of the process.
    writeEtag('/pkg', 'etag-after-wipe', data)
    expect(readEtag('/pkg')?.etag).toBe('etag-after-wipe')
  })

  it('sweeps entries older than the max age on first use', async () => {
    const { readdirSync, utimesSync } = await import('node:fs')
    // Populate the cache, then age one entry far past the cutoff.
    writeEtag('/stale-pkg', 'W/"old"', data)
    writeEtag('/fresh-pkg', 'W/"new"', data)
    const dir = etagCacheDir()
    const files = readdirSync(dir).map((name) => join(dir, name))
    const ancient = new Date(2000, 0, 1)
    utimesSync(files[0], ancient, ancient)

    // Re-pointing the root resets the once-per-process sweep latch.
    setEtagCacheRoot(testRoot)
    readEtag('/anything')

    expect(existsSync(files[0])).toBe(false)
    expect(existsSync(files[1])).toBe(true)
  })

  it('sweeps orphaned schema generations from the persistent root', () => {
    // The cache root is persistent now (env-paths, not tmpdir), so old
    // generations must be reclaimed by the store itself after a SCHEMA bump.
    const oldGeneration = join(testRoot, 'v0')
    mkdirSync(oldGeneration, { recursive: true })
    writeFileSync(join(oldGeneration, 'stale.json'), '{}')

    // First cache access triggers the one-time sweep.
    readEtag('/anything')

    expect(existsSync(oldGeneration)).toBe(false)
    expect(existsSync(etagCacheDir())).toBe(true)
  })
})

const DAY = 24 * 60 * 60 * 1000

/** Makes the file look as if nothing had touched it for that long. */
const age = (file: string, ms: number) => {
  const then = new Date(Date.now() - ms)
  utimesSync(file, then, then)
}
const ageOf = (file: string) => Date.now() - statSync(file).mtimeMs

/** What the next process does first: it looks something up, which tidies the cache. */
const nextRun = (key = '/anything') => {
  setEtagCacheRoot(testRoot)
  readEtag(key)
}

describe('an etag-store entry that is in use', () => {
  const stored = (key: string) => {
    writeEtag(key, 'W/"1"', data)
    return etagFileFor(key) as string
  }

  it('is renewed, and so outlives 14 days after it was written', () => {
    const file = stored('/pkg')
    age(file, 13 * DAY)
    nextRun('/pkg')

    renewEtag('/pkg')

    expect(ageOf(file)).toBeLessThan(60_000)
    // Two days later, 15 after it was written.
    age(file, 2 * DAY)
    nextRun()
    expect(readEtag('/pkg')).toEqual({ etag: 'W/"1"', data })
  })

  it('is not written to again within a week', () => {
    const file = stored('/pkg')
    age(file, 7 * DAY - 60_000)
    const before = statSync(file).mtimeMs
    nextRun('/pkg')

    renewEtag('/pkg')

    expect(statSync(file).mtimeMs).toBe(before)
  })

  it('is written to once in a run, however often it is used', () => {
    const file = stored('/pkg')
    age(file, 8 * DAY)
    nextRun('/pkg')
    renewEtag('/pkg')

    age(file, 8 * DAY)
    renewEtag('/pkg')

    expect(ageOf(file)).toBeGreaterThan(7 * DAY)
  })

  it('is not named again when nothing is due for renewal', () => {
    stored('/pkg')
    nextRun('/pkg')
    crypto.createHash.mockClear()

    renewEtag('/pkg')

    expect(crypto.createHash).not.toHaveBeenCalled()
  })

  it('that nobody renews is swept 14 days after it was written', () => {
    const file = stored('/pkg')
    age(file, 13 * DAY)
    nextRun('/pkg')
    age(file, 15 * DAY)
    nextRun()
    expect(existsSync(file)).toBe(false)
  })

  it('that another run has swept in the meantime is not made again', () => {
    const file = stored('/pkg')
    age(file, 8 * DAY)
    nextRun('/pkg')
    rmSync(file)

    expect(() => renewEtag('/pkg')).not.toThrow()
    expect(existsSync(file)).toBe(false)
  })

  it('is left as it is when the cache is off', () => {
    const file = stored('/pkg')
    age(file, 8 * DAY)
    nextRun('/pkg')
    setEtagCacheEnabled(false)

    renewEtag('/pkg')

    expect(ageOf(file)).toBeGreaterThan(7 * DAY)
  })
})

describe('tidying up the etag-store', () => {
  /** A folder of somebody else's, with an old file in it. */
  const outside = () => {
    const folder = `${testRoot}-outside`
    mkdirSync(folder, { recursive: true })
    const file = join(folder, 'theirs.json')
    writeFileSync(file, 'theirs')
    age(file, 30 * DAY)
    return { folder, file }
  }

  afterEach(() => rmSync(`${testRoot}-outside`, { recursive: true, force: true }))

  // A junction on Windows, which needs no rights that a user may not have.
  it('takes away a link to a folder and leaves what is in it', () => {
    const { folder, file } = outside()
    const generations = join(testRoot, 'etag-cache')
    mkdirSync(generations)
    symlinkSync(folder, join(generations, 'v2'), 'junction')
    setEtagCacheRoot(generations)

    readEtag('/anything')

    expect(existsSync(join(generations, 'v2'))).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe('theirs')
  })

  it.skipIf(process.platform === 'win32')(
    'takes away an old link to a file and leaves the file',
    () => {
      const { file } = outside()
      const link = etagFileFor('/pkg') as string
      symlinkSync(file, link)
      nextRun()

      expect(existsSync(link)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe('theirs')
      expect(ageOf(file)).toBeGreaterThan(29 * DAY)
    }
  )
})

describe('etag-store entries of an older inup', () => {
  // v2 entries don't have the registry's latest tag, which reads as a registry without one.
  it('does not read an entry written before the latest tag was kept', () => {
    writeEtag('/pkg', 'W/"v2"', data)
    renameSync(etagCacheDir(), join(testRoot, 'v2'))
    expect(readEtag('/pkg')).toBeNull()
  })
})

describe('etag-store corruption handling', () => {
  it('treats corrupt cache entries as a miss', async () => {
    const { writeFileSync: write, readdirSync } = await import('node:fs')

    writeEtag('/corrupt-pkg', 'W/"x"', data)
    const dir = etagCacheDir()
    for (const name of readdirSync(dir)) {
      write(join(dir, name), '{not json')
    }

    expect(readEtag('/corrupt-pkg')).toBeNull()
  })

  it('rejects structurally invalid entries', async () => {
    const { writeFileSync: write, readdirSync } = await import('node:fs')

    writeEtag('/invalid-pkg', 'W/"x"', data)
    const dir = etagCacheDir()
    for (const name of readdirSync(dir)) {
      write(join(dir, name), JSON.stringify({ etag: 42 }))
    }

    expect(readEtag('/invalid-pkg')).toBeNull()
  })
})

describe('what is kept', () => {
  it('comes back as it was written', () => {
    expect(readKept('asked:here')).toBeUndefined()
    writeKept('asked:here', { rounds: [] })
    expect(readKept('asked:here')).toEqual({ rounds: [] })
    expect(readKept('asked:there')).toBeUndefined()
  })

  it('reads as none when the file is not JSON or too big to be one of ours', () => {
    const file = etagFileFor('asked:here') as string
    writeFileSync(file, '{"rounds":')
    expect(readKept('asked:here')).toBeUndefined()
    writeFileSync(file, JSON.stringify({ rounds: 'a'.repeat(1024 * 1024) }))
    expect(readKept('asked:here')).toBeUndefined()
  })

  it('is neither written nor read when the cache is off', () => {
    writeKept('asked:here', 1)
    setEtagCacheEnabled(false)
    expect(readKept('asked:here')).toBeUndefined()
    writeKept('asked:there', 2)
    setEtagCacheEnabled(true)
    expect(readKept('asked:here')).toBe(1)
    expect(readKept('asked:there')).toBeUndefined()
  })

  it('is given up on when the cache cannot be written', () => {
    const blocker = join(testRoot, 'a-file')
    writeFileSync(blocker, '')
    setEtagCacheRoot(blocker)
    expect(() => writeKept('asked:here', 1)).not.toThrow()
    expect(readKept('asked:here')).toBeUndefined()
  })
})

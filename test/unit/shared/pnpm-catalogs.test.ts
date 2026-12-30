import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isCatalogReference,
  PnpmCatalogs,
  writeCatalogUpdates,
} from '../../../src/shared/pnpm-catalogs'
import { diskFull } from '../../helpers/disk-full'

// A top-level import of yaml would run this factory as soon as pnpm-catalogs loads. The
// on-demand require() goes around vitest's module graph, so it must never run.
const yamlImports = vi.hoisted(() => ({ count: 0 }))
vi.mock('yaml', async (importOriginal) => {
  yamlImports.count++
  return importOriginal()
})

// Real fs, except a test can arm the next writeFileSync to fail halfway like a full disk.
vi.mock('node:fs', async (importOriginal) => {
  const { withDiskFull } = await import('../../helpers/disk-full')
  return withDiskFull(await importOriginal())
})

const FIXTURE = `# workspace layout
packages:
  - packages/*

# shared dependency ranges
catalog:
  react: ^18.2.0
  lodash: ^4.17.0 # keep in sync with legacy app

catalogs:
  react19:
    react: ^19.0.0
`

describe('pnpm-catalogs', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'inup-catalogs-test-'))
  })

  afterEach(() => {
    if (testDir && existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true })
    }
  })

  const writeWorkspaceFile = (content: string): string => {
    const path = join(testDir, 'pnpm-workspace.yaml')
    writeFileSync(path, content)
    return path
  }

  describe('load edge cases', () => {
    const nothingIn = (catalogs: PnpmCatalogs | null) => ({
      entries: catalogs?.entriesOf('default'),
      unusable: catalogs?.unusable,
    })

    it('has no catalogs for an empty workspace file', () => {
      writeWorkspaceFile('')

      expect(nothingIn(PnpmCatalogs.load(testDir))).toEqual({ entries: [], unusable: undefined })
    })

    it('has no catalogs for a folder with the name of the workspace file', () => {
      mkdirSync(join(testDir, 'pnpm-workspace.yaml'))

      expect(nothingIn(PnpmCatalogs.load(testDir))).toEqual({ entries: [], unusable: undefined })
    })

    it('says why a file can not be used', () => {
      const why = (content: string) => {
        writeWorkspaceFile(content)
        return PnpmCatalogs.load(testDir)?.unusable
      }

      expect(why('catalog:\n  a: ^1.0.0\n b: ^1.0.0\n')).toBe('line 3 is not valid YAML')
      expect(why('a\0b')).toBe('it is not UTF-8 text')
      // pnpm stops at this, whatever the two hold.
      expect(why('catalog: {}\ncatalogs:\n  default:\n    a: ^1.0.0\n')).toBe(
        'it has the default catalog twice: catalog and catalogs.default'
      )
      expect(why('catalog:\ncatalogs:\n  default:\n    a: ^1.0.0\n')).toBeUndefined()
    })

    it('drops catalogs whose entries are all non-strings', () => {
      writeWorkspaceFile('catalog:\n  react: 18\ncatalogs:\n  next:\n    react: ^19.0.0\n')

      const catalogs = PnpmCatalogs.load(testDir)
      expect(catalogs?.resolve('react', 'catalog:')).toBeNull()
      expect(catalogs?.resolve('react', 'catalog:next')).toEqual({
        catalog: 'next',
        range: '^19.0.0',
      })
    })
  })

  describe('isCatalogReference', () => {
    it('matches the catalog protocol only', () => {
      expect(isCatalogReference('catalog:')).toBe(true)
      expect(isCatalogReference('catalog:react19')).toBe(true)
      expect(isCatalogReference('^1.0.0')).toBe(false)
      expect(isCatalogReference('workspace:*')).toBe(false)
    })
  })

  describe('PnpmCatalogs.load', () => {
    it('loads default and named catalogs from the nearest workspace file', () => {
      const path = writeWorkspaceFile(FIXTURE)
      const nested = join(testDir, 'packages', 'app')
      mkdirSync(nested, { recursive: true })

      const catalogs = PnpmCatalogs.load(nested)

      expect(catalogs).not.toBeNull()
      expect(catalogs!.path).toBe(path)
      expect(catalogs!.resolve('react', 'catalog:')).toEqual({
        catalog: 'default',
        range: '^18.2.0',
      })
      expect(catalogs!.resolve('react', 'catalog:react19')).toEqual({
        catalog: 'react19',
        range: '^19.0.0',
      })
    })

    it('returns null when there is no workspace file', () => {
      expect(PnpmCatalogs.load(testDir)).toBeNull()
    })

    it('requires the yaml library only once there is a workspace file to read', () => {
      // Most projects have none, and yaml costs ~10 ms to load.
      const nodeRequire = createRequire(import.meta.url)
      const yamlPath = nodeRequire.resolve('yaml')
      delete nodeRequire.cache[yamlPath]

      expect(PnpmCatalogs.load(testDir)).toBeNull()
      expect(nodeRequire.cache[yamlPath]).toBeUndefined()

      writeWorkspaceFile(FIXTURE)
      expect(PnpmCatalogs.load(testDir)?.entriesOf('react19')).toEqual([
        { name: 'react', range: '^19.0.0' },
      ])
      expect(nodeRequire.cache[yamlPath]).toBeDefined()
      expect(yamlImports.count).toBe(0)
    })

    it('has no catalogs when the workspace file defines none', () => {
      writeWorkspaceFile('packages:\n  - packages/*\n')
      expect(PnpmCatalogs.load(testDir)?.entriesOf('default')).toEqual([])
    })

    it('does not throw on malformed yaml', () => {
      writeWorkspaceFile('catalog: [unclosed\n  - {{{')
      expect(PnpmCatalogs.load(testDir)?.unusable).toMatch(/is not valid YAML$/)
    })
  })

  describe('entriesOf', () => {
    it('lists every entry of a catalog and returns [] for unknown ones', () => {
      writeWorkspaceFile(FIXTURE)
      const catalogs = PnpmCatalogs.load(testDir)!

      expect(catalogs.entriesOf('default')).toEqual([
        { name: 'react', range: '^18.2.0' },
        { name: 'lodash', range: '^4.17.0' },
      ])
      expect(catalogs.entriesOf('react19')).toEqual([{ name: 'react', range: '^19.0.0' }])
      expect(catalogs.entriesOf('missing')).toEqual([])
    })
  })

  describe('resolve', () => {
    it('resolves catalog:default to the default catalog and misses cleanly', () => {
      writeWorkspaceFile(FIXTURE)
      const catalogs = PnpmCatalogs.load(testDir)!

      expect(catalogs.resolve('react', 'catalog:default')).toEqual({
        catalog: 'default',
        range: '^18.2.0',
      })
      expect(catalogs.resolve('lodash', 'catalog:react19')).toBeNull() // not in that catalog
      expect(catalogs.resolve('zod', 'catalog:')).toBeNull() // not in any catalog
      expect(catalogs.resolve('react', 'catalog:missing')).toBeNull() // catalog does not exist
      expect(catalogs.resolve('react', '^18.0.0')).toBeNull() // not a catalog ref
    })
  })

  describe('writeCatalogUpdates', () => {
    it('rewrites targeted ranges while preserving comments and untouched entries', () => {
      const path = writeWorkspaceFile(FIXTURE)

      writeCatalogUpdates(path, [
        { catalog: 'default', name: 'react', range: '^18.3.1' },
        { catalog: 'react19', name: 'react', range: '^19.2.0' },
      ])

      const raw = readFileSync(path, 'utf8')
      expect(raw).toContain('react: ^18.3.1')
      expect(raw).toContain('react: ^19.2.0')
      // Untouched content and comments survive the round-trip.
      expect(raw).toContain('# workspace layout')
      expect(raw).toContain('# shared dependency ranges')
      expect(raw).toContain('lodash: ^4.17.0 # keep in sync with legacy app')
      expect(raw).toContain('- packages/*')
      // The old ranges are gone.
      expect(raw).not.toContain('^18.2.0')
      expect(raw).not.toContain('^19.0.0')
    })

    it('writes the default catalog to catalogs.default when declared there', () => {
      const path = writeWorkspaceFile('catalogs:\n  default:\n    react: ^18.2.0\n')

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])

      const raw = readFileSync(path, 'utf8')
      expect(raw).toContain('react: ^18.3.1')
      expect(raw).not.toContain('^18.2.0')
      expect(raw).not.toMatch(/^catalog:/m) // no top-level catalog map invented
    })

    it('skips entries that no longer exist instead of inventing structure', () => {
      const path = writeWorkspaceFile(FIXTURE)

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'ghost', range: '^1.0.0' }])

      const raw = readFileSync(path, 'utf8')
      expect(raw).not.toContain('ghost')
      expect(raw).toContain('react: ^18.2.0')
    })

    it('preserves quote style on updated and untouched entries', () => {
      const path = writeWorkspaceFile('catalog:\n  react: "^18.2.0"\n  lodash: "^4.17.0"\n')

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])

      const raw = readFileSync(path, 'utf8')
      expect(raw).toContain('react: "^18.3.1"')
      expect(raw).toContain('lodash: "^4.17.0"')
    })

    it('applies the surviving updates even when some entries are missing', () => {
      const path = writeWorkspaceFile(FIXTURE)

      writeCatalogUpdates(path, [
        { catalog: 'default', name: 'ghost', range: '^1.0.0' },
        { catalog: 'default', name: 'react', range: '^18.3.1' },
      ])

      const raw = readFileSync(path, 'utf8')
      expect(raw).not.toContain('ghost')
      expect(raw).toContain('react: ^18.3.1')
    })

    it('changes nothing but the version text, whatever the file looks like', () => {
      const content = [
        '# four-space indent, inline comments, long flow lists: all of it stays',
        'packages:',
        '    - "packages/*"   # members',
        'catalogs:',
        '    legacy:',
        "        lodash:   '^4.17.0'   # keep quotes",
        '        react: &react "^18.0.0"',
        '        preact: { compat: x }',
        '    flow: {vue: ^3.0.0, "@vue/compiler-sfc": ~3.0.0}',
        'onlyBuiltDependencies: [esbuild, "@swc/core", a-very-long-package-name-number-one, a-very-long-package-name-number-two]',
        '',
        '',
      ].join('\n')
      const path = writeWorkspaceFile(content)

      const skipped = writeCatalogUpdates(path, [
        { catalog: 'flow', name: '@vue/compiler-sfc', range: '~3.0.11' },
        { catalog: 'legacy', name: 'lodash', range: '^4.17.21' },
        { catalog: 'legacy', name: 'react', range: '^18.3.1' },
        { catalog: 'flow', name: 'vue', range: '^3.5.0' },
      ])

      expect(skipped).toEqual([])
      expect(readFileSync(path, 'utf8')).toBe(
        content
          .replace("'^4.17.0'", "'^4.17.21'")
          .replace('"^18.0.0"', '"^18.3.1"')
          .replace('vue: ^3.0.0', 'vue: ^3.5.0')
          .replace('~3.0.0', '~3.0.11')
      )
    })

    it('keeps CRLF line endings and a byte order mark', () => {
      const content = '\uFEFFcatalog:\r\n  react: ^18.0.0 # pinned\r\n  vue: ^3.0.0\r\n'
      const path = writeWorkspaceFile(content)

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])

      expect(readFileSync(path, 'utf8')).toBe(content.replace('^18.0.0', '^18.3.1'))
    })

    it('writes catalogs whose name YAML reads as a number', () => {
      // `18:` is the number 18 to a YAML parser; pnpm resolves "catalog:18" against it.
      const content = 'catalogs:\n  18:\n    react: ^18.0.0\n  1.5:\n    vue: ^3.0.0\n'
      const path = writeWorkspaceFile(content)
      expect(PnpmCatalogs.load(testDir)?.resolve('react', 'catalog:18')).not.toBeNull()

      const skipped = writeCatalogUpdates(path, [
        { catalog: '18', name: 'react', range: '^18.3.1' },
        { catalog: '1.5', name: 'vue', range: '^3.5.0' },
      ])

      expect(skipped).toEqual([])
      expect(readFileSync(path, 'utf8')).toBe(
        'catalogs:\n  18:\n    react: ^18.3.1\n  1.5:\n    vue: ^3.5.0\n'
      )
    })

    it('replaces an alias with the version, leaving the anchor it pointed at alone', () => {
      const path = writeWorkspaceFile(
        'catalogs:\n  a:\n    react: &r ^18.0.0\n  b:\n    react: *r\n'
      )

      writeCatalogUpdates(path, [{ catalog: 'b', name: 'react', range: '^19.0.0' }])

      expect(readFileSync(path, 'utf8')).toBe(
        'catalogs:\n  a:\n    react: &r ^18.0.0\n  b:\n    react: ^19.0.0\n'
      )
    })

    it('replaces a block scalar without joining the line after it', () => {
      const path = writeWorkspaceFile('catalog:\n  react: |-\n    ^18.0.0\n  vue: ^3.0.0\n')

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])

      expect(readFileSync(path, 'utf8')).toBe('catalog:\n  react: ^18.3.1\n  vue: ^3.0.0\n')
    })

    it('quotes a range YAML would not read back as plain text', () => {
      // `>` opens a block scalar, so `>=1.0.0` is only a string inside quotes.
      const path = writeWorkspaceFile('catalog:\n  a: |-\n    >=1.0.0\n  b: ">=1.0.0"\n')

      writeCatalogUpdates(path, [
        { catalog: 'default', name: 'a', range: '>=1.2.0' },
        { catalog: 'default', name: 'b', range: '>=1.3.0' },
      ])

      expect(readFileSync(path, 'utf8')).toBe('catalog:\n  a: ">=1.2.0"\n  b: ">=1.3.0"\n')
    })

    it('returns the entries that no longer exist, so nothing claims they were written', () => {
      const path = writeWorkspaceFile(FIXTURE)
      const gone = { catalog: 'default', name: 'zod', range: '^4.0.0' }

      expect(
        writeCatalogUpdates(path, [gone, { catalog: 'default', name: 'react', range: '^18.3.1' }])
      ).toEqual([gone])
      expect(readFileSync(path, 'utf8')).toContain('react: ^18.3.1')
    })

    // Half of an edit made while inup was running. The parser still finds `react` in all of them.
    it.each([
      ['a wrong indent', 'catalog:\n  react: ^18.0.0\n    lodash: ^4.17.0\n    vue: 3.0.0\n'],
      ['a missing comma', 'catalog: { react: ^18.0.0 lodash: ^4.17.0, vue: 3.0.0 }\n'],
      ['an open quote', 'catalog:\n  react: "^18.0.0\n  lodash: ^4.17.0\n'],
    ])('refuses a file with %s, instead of losing entries', (_, raw) => {
      const path = writeWorkspaceFile(raw)

      expect(() =>
        writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])
      ).toThrow(/^line \d is not valid YAML$/)
      expect(readFileSync(path, 'utf8')).toBe(raw)
    })

    it('counts an entry without a version as gone', () => {
      const raw = 'catalog:\n  react:\n  vue: ^3.0.0\n'
      const path = writeWorkspaceFile(raw)
      const react = { catalog: 'default', name: 'react', range: '^18.3.1' }

      expect(writeCatalogUpdates(path, [react])).toEqual([react])
      expect(readFileSync(path, 'utf8')).toBe(raw)
    })

    it('does not touch the file when no entry is left to write', () => {
      const path = writeWorkspaceFile('packages: [a]\n')
      const before = statSync(path).ino

      writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])

      // An atomic write replaces the inode, so the same one means no write at all.
      expect(statSync(path).ino).toBe(before)
    })

    it('leaves pnpm-workspace.yaml intact when the disk fills up mid-write', () => {
      const path = writeWorkspaceFile(FIXTURE)

      diskFull.armed = true
      try {
        expect(() =>
          writeCatalogUpdates(path, [{ catalog: 'default', name: 'react', range: '^18.3.1' }])
        ).toThrow('ENOSPC')
      } finally {
        diskFull.armed = false
      }

      // The failed write never touched the real file, and left no temp file behind.
      expect(readFileSync(path, 'utf8')).toBe(FIXTURE)
      expect(readdirSync(testDir)).toEqual(['pnpm-workspace.yaml'])
    })
  })

  describe('malformed catalog values', () => {
    it('ignores non-string and empty values without crashing', () => {
      // YAML parses an unquoted `18` as a number and a bare key as null;
      // neither is a usable range, and neither may break the load.
      writeWorkspaceFile('catalog:\n  react: 18\n  lodash:\n  zod: ^3.0.0\n')

      const catalogs = PnpmCatalogs.load(testDir)!

      expect(catalogs.resolve('zod', 'catalog:')).toEqual({ catalog: 'default', range: '^3.0.0' })
      expect(catalogs.resolve('react', 'catalog:')).toBeNull()
      expect(catalogs.resolve('lodash', 'catalog:')).toBeNull()
    })

    it('has no catalogs for structurally garbage catalog shapes', () => {
      writeWorkspaceFile('catalog:\n  - not\n  - a-map\ncatalogs: nope\n')

      expect(PnpmCatalogs.load(testDir)?.entriesOf('default')).toEqual([])
    })
  })
})

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  collectDependenciesAsync,
  findAllPackageJsonFilesAsync,
  findPackageJson,
  readPackageJson,
} from '../../../../src/shared/fs'
import { readFolder } from '../../../../src/shared/fs/folders'
import { shuffleDisk } from '../../../helpers/shuffled-disk.cjs'

describe('filesystem utils', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'inup-fs-test-'))
  })

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true })
    }
  })

  describe('findPackageJson()', () => {
    it('should find package.json in current directory', () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'test' }))

      const result = findPackageJson(testDir)
      expect(result).toBe(join(testDir, 'package.json'))
    })

    it('should return null when package.json does not exist', () => {
      const result = findPackageJson(testDir)
      expect(result).toBeNull()
    })
  })

  describe('readPackageJson()', () => {
    it('should read and parse valid package.json', () => {
      const packageJson = {
        name: 'test-package',
        version: '1.0.0',
        dependencies: {
          chalk: '^5.0.0',
        },
      }
      const path = join(testDir, 'package.json')
      writeFileSync(path, JSON.stringify(packageJson))

      const result = readPackageJson(path)
      expect(result).toEqual(packageJson)
    })

    it('should throw error for invalid JSON', () => {
      const path = join(testDir, 'package.json')
      writeFileSync(path, 'invalid json{')

      expect(() => readPackageJson(path)).toThrow(`${path} could not be read: Unexpected token`)
    })

    it.each(['null', '[]', '"text"'])('should throw error for %s, which is no manifest', (text) => {
      const path = join(testDir, 'package.json')
      writeFileSync(path, text)

      expect(() => readPackageJson(path)).toThrow(`${path} could not be read: expected a JSON obj`)
    })

    it('should quote a broken file on one line, and without its escape codes', () => {
      const path = join(testDir, 'package.json')
      writeFileSync(path, '{\n  "a": \u001b[2Joops\n}')

      expect(() => readPackageJson(path)).toThrow(/^[ -~]+$/)
    })

    it('should throw error for non-existent file', () => {
      const path = join(testDir, 'non-existent.json')

      expect(() => readPackageJson(path)).toThrow(`${path} could not be read: ENOENT`)
    })
  })

  describe('collectDependenciesAsync()', () => {
    it('should collect dependencies and devDependencies by default', async () => {
      const packageJson = {
        name: 'test',
        dependencies: {
          chalk: '^5.0.0',
          commander: '^12.0.0',
        },
        devDependencies: {
          typescript: '^5.0.0',
        },
      }
      const path = join(testDir, 'package.json')
      writeFileSync(path, JSON.stringify(packageJson))

      const result = await collectDependenciesAsync(path)

      expect(result).toHaveLength(3)
      expect(result).toContainEqual({
        name: 'chalk',
        version: '^5.0.0',
        type: 'dependencies',
        packageJsonPath: path,
      })
      expect(result).toContainEqual({
        name: 'typescript',
        version: '^5.0.0',
        type: 'devDependencies',
        packageJsonPath: path,
      })
    })

    it('should include peerDependencies', async () => {
      const packageJson = {
        name: 'test',
        peerDependencies: {
          react: '^18.0.0',
        },
      }
      const path = join(testDir, 'package.json')
      writeFileSync(path, JSON.stringify(packageJson))

      const result = await collectDependenciesAsync(path)

      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({
        name: 'react',
        type: 'peerDependencies',
      })
    })

    it('should include optionalDependencies', async () => {
      const packageJson = {
        name: 'test',
        optionalDependencies: {
          fsevents: '^2.0.0',
        },
      }
      const path = join(testDir, 'package.json')
      writeFileSync(path, JSON.stringify(packageJson))

      const result = await collectDependenciesAsync(path)

      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({
        name: 'fsevents',
        type: 'optionalDependencies',
      })
    })

    it('should declare nothing for a malformed package.json', async () => {
      const validPath = join(testDir, 'valid', 'package.json')
      const invalidPath = join(testDir, 'invalid', 'package.json')

      mkdirSync(join(testDir, 'valid'), { recursive: true })
      mkdirSync(join(testDir, 'invalid'), { recursive: true })

      writeFileSync(validPath, JSON.stringify({ name: 'valid', dependencies: { chalk: '5.0.0' } }))
      writeFileSync(invalidPath, 'invalid json{')

      expect(await collectDependenciesAsync(validPath)).toHaveLength(1)
      expect(await collectDependenciesAsync(invalidPath)).toEqual([])
    })
  })

  describe('findAllPackageJsonFilesAsync() basics', () => {
    it('should find package.json in root directory', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir)

      expect(result).toHaveLength(1)
      expect(result[0]).toBe(join(testDir, 'package.json'))
    })

    it('should skip directories matching exclude patterns', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const testPkgDir = join(testDir, 'test-package')
      mkdirSync(testPkgDir, { recursive: true })
      writeFileSync(join(testPkgDir, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir, ['^test-'])

      expect(result).toHaveLength(1)
      expect(result[0]).toBe(join(testDir, 'package.json'))
    })

    it('should handle empty directories', async () => {
      const result = await findAllPackageJsonFilesAsync(testDir)
      expect(result).toHaveLength(0)
    })

    it('should call progress callback', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const progressCalls: Array<{ current: string; found: number }> = []

      await findAllPackageJsonFilesAsync(testDir, [], 10, (current, found) => {
        progressCalls.push({ current, found })
      })

      expect(progressCalls.length).toBeGreaterThan(0)
    })

    it('reports each package.json as it is found, before it knows the others', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')
      mkdirSync(join(testDir, 'packages', 'a'), { recursive: true })
      writeFileSync(join(testDir, 'packages', 'a', 'package.json'), '{}')
      const found: string[] = []

      const result = await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onPackageJson: (path) => found.push(path),
      })

      expect(found.sort()).toEqual([...result].sort())
      expect(found).toHaveLength(2)
    })

    it('returns them by folder, with those inside a folder right after its own', async () => {
      const folders = ['.', 'apps/web', 'packages/a', 'packages/a/inner', 'packages/a-b', 'z']
      for (const folder of folders) {
        mkdirSync(join(testDir, folder), { recursive: true })
        writeFileSync(join(testDir, folder, 'package.json'), '{}')
      }

      for (let diskOrder = 1; diskOrder <= 5; diskOrder++) {
        const restoreDisk = shuffleDisk(diskOrder)
        const result = await findAllPackageJsonFilesAsync(testDir).finally(restoreDisk)

        expect(result).toEqual(folders.map((folder) => join(testDir, folder, 'package.json')))
      }
    })

    it('ignores a directory literally named package.json', async () => {
      // A directory can legally be called package.json; collecting it would feed a
      // directory path into readFileSync later.
      mkdirSync(join(testDir, 'weird', 'package.json'), { recursive: true })
      writeFileSync(join(testDir, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir)

      expect(result).toEqual([join(testDir, 'package.json')])
    })

    it('finds packages inside non-ASCII directory names', async () => {
      const unicodeDir = join(testDir, 'pákkage-日本-🚀')
      mkdirSync(unicodeDir, { recursive: true })
      writeFileSync(join(unicodeDir, 'package.json'), '{}')

      expect(await findAllPackageJsonFilesAsync(testDir)).toEqual([
        join(unicodeDir, 'package.json'),
      ])
    })

    it('applies forward-slash exclude patterns to nested paths on every platform', async () => {
      // Users write excludes with `/` (e.g. ^packages/skipme); on Windows the relative
      // path is backslashed, so matching depends on the internal posix normalization.
      const keep = join(testDir, 'packages', 'keep')
      const skip = join(testDir, 'packages', 'skipme')
      mkdirSync(keep, { recursive: true })
      mkdirSync(skip, { recursive: true })
      writeFileSync(join(keep, 'package.json'), '{}')
      writeFileSync(join(skip, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir, ['^packages/skipme(?:/|$)'])

      expect(result).toEqual([join(keep, 'package.json')])
    })
  })

  describe('scanDirs override and skip warnings', () => {
    function seedLibPackage(): string {
      writeFileSync(join(testDir, 'package.json'), '{}')
      const libPkgDir = join(testDir, 'lib', 'inner')
      mkdirSync(libPkgDir, { recursive: true })
      writeFileSync(join(libPkgDir, 'package.json'), '{}')
      return join(libPkgDir, 'package.json')
    }

    it('skips a package under lib/ by default', async () => {
      seedLibPackage()
      const result = await findAllPackageJsonFilesAsync(testDir)
      expect(result).toEqual([join(testDir, 'package.json')])
    })

    it('finds a package under lib/ when scanDirs includes "lib"', async () => {
      const libPkg = seedLibPackage()
      const result = await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        scanDirs: ['lib'],
      })
      expect(result).toContain(libPkg)
    })

    it('fires onSkippedPackageDir for a pruned dir that holds a package.json', async () => {
      seedLibPackage()
      const skipped: string[] = []
      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })
      expect(skipped).toContain('lib')
    })

    it('does not fire onSkippedPackageDir when the dir is re-included via scanDirs', async () => {
      seedLibPackage()
      const skipped: string[] = []
      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        scanDirs: ['lib'],
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })
      expect(skipped).toHaveLength(0)
    })

    it('skips dunder-prefixed tooling dirs, whose manifests are not real packages', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')
      for (const dir of ['__fixtures__', '__mocks__', '__tests__', '__generated__']) {
        const pkg = join(testDir, 'src', dir, 'monorepo')
        mkdirSync(pkg, { recursive: true })
        writeFileSync(join(pkg, 'package.json'), '{}')
      }
      const skipped: string[] = []
      const result = await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })
      expect(result).toEqual([join(testDir, 'package.json')])
      expect(skipped).toHaveLength(0)
    })

    it('scans a dunder or hidden dir that scanDirs opts back in', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')
      const generated = join(testDir, '__generated__', 'sdk')
      const hidden = join(testDir, '.tooling', 'plugin')
      for (const dir of [generated, hidden]) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'package.json'), '{}')
      }
      const options = { scanDirs: ['__generated__', '.tooling'] }
      const result = await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, options)
      expect(result).toContain(join(generated, 'package.json'))
      expect(result).toContain(join(hidden, 'package.json'))
    })

    it('does not warn for node_modules or build-output dirs even when they hold a package.json', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')
      // node_modules always holds package.json files — warning here would be pure noise
      const nm = join(testDir, 'node_modules', 'pkg')
      mkdirSync(nm, { recursive: true })
      writeFileSync(join(nm, 'package.json'), '{}')
      // dist is build output — a package.json there is expected, not a "silently skipped package"
      const dist = join(testDir, 'dist')
      mkdirSync(dist, { recursive: true })
      writeFileSync(join(dist, 'package.json'), '{}')

      const skipped: string[] = []
      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })
      expect(skipped).toHaveLength(0)
    })
  })

  describe('findAllPackageJsonFilesAsync()', () => {
    it('should find package.json files recursively', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const packagesDir = join(testDir, 'packages')
      mkdirSync(join(packagesDir, 'pkg-a'), { recursive: true })
      mkdirSync(join(packagesDir, 'pkg-b'), { recursive: true })

      writeFileSync(join(packagesDir, 'pkg-a', 'package.json'), '{}')
      writeFileSync(join(packagesDir, 'pkg-b', 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir)

      expect(result).toHaveLength(3)
      expect(result).toContain(join(testDir, 'package.json'))
      expect(result).toContain(join(packagesDir, 'pkg-a', 'package.json'))
      expect(result).toContain(join(packagesDir, 'pkg-b', 'package.json'))
    })

    it('should skip node_modules directories and exclude patterns', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const nodeModulesDir = join(testDir, 'node_modules', 'some-package')
      const excludedDir = join(testDir, 'skip-me')
      mkdirSync(nodeModulesDir, { recursive: true })
      mkdirSync(excludedDir, { recursive: true })

      writeFileSync(join(nodeModulesDir, 'package.json'), '{}')
      writeFileSync(join(excludedDir, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir, ['^skip-me'])

      expect(result).toEqual([join(testDir, 'package.json')])
    })

    it('should skip hidden directories', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      const hiddenDir = join(testDir, '.turbo', 'nested-package')
      mkdirSync(hiddenDir, { recursive: true })
      writeFileSync(join(hiddenDir, 'package.json'), '{}')

      const result = await findAllPackageJsonFilesAsync(testDir)

      expect(result).toEqual([join(testDir, 'package.json')])
    })

    it('should name the folder it is in while the scan takes long', async () => {
      writeFileSync(join(testDir, 'package.json'), '{}')

      mkdirSync(join(testDir, 'large-dir'), { recursive: true })

      const progressCalls: Array<{ current: string; found: number }> = []
      let now = 0
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
        now += 300
        return now
      })

      try {
        await findAllPackageJsonFilesAsync(testDir, [], 10, (current, found) => {
          progressCalls.push({ current, found })
        })
      } finally {
        dateNowSpy.mockRestore()
      }

      expect(progressCalls.length).toBeGreaterThan(1)
      expect(progressCalls.some((call) => call.current === 'large-dir')).toBe(true)
    })

    it('should respect max depth limit', async () => {
      let currentDir = testDir
      for (let i = 0; i < 15; i++) {
        currentDir = join(currentDir, `level-${i}`)
        mkdirSync(currentDir, { recursive: true })
        writeFileSync(join(currentDir, 'package.json'), '{}')
      }

      const result = await findAllPackageJsonFilesAsync(testDir, [], 5)

      expect(result.length).toBeLessThan(15)
    })
  })

  describe('scan edge paths', () => {
    it('warns when a pruned lib dir holds a package.json directly', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      mkdirSync(join(testDir, 'lib'))
      writeFileSync(join(testDir, 'lib', 'package.json'), JSON.stringify({ name: 'inner' }))
      const skipped: string[] = []

      const files = await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })

      expect(files).toEqual([join(testDir, 'package.json')])
      expect(skipped).toEqual(['lib'])
    })

    it('does not warn for a pruned lib dir whose children hold no packages', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      mkdirSync(join(testDir, 'lib'))
      mkdirSync(join(testDir, 'lib', '.hidden'))
      writeFileSync(join(testDir, 'lib', 'index.js'), '')
      mkdirSync(join(testDir, 'lib', 'nested'))
      writeFileSync(join(testDir, 'lib', 'nested', 'index.js'), '')
      const skipped: string[] = []

      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onSkippedPackageDir: (dir) => skipped.push(dir),
      })

      expect(skipped).toEqual([])
    })

    it('treats an unreadable pruned lib dir as packageless', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      mkdirSync(join(testDir, 'lib'))
      chmodSync(join(testDir, 'lib'), 0o000)
      const skipped: string[] = []

      try {
        await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
          onSkippedPackageDir: (dir) => skipped.push(dir),
        })
        expect(skipped).toEqual([])
      } finally {
        chmodSync(join(testDir, 'lib'), 0o755)
      }
    })

    it('survives symlink cycles and broken symlinks', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      mkdirSync(join(testDir, 'a'))
      // Cycle: a/loop points back at the root that is already being scanned.
      symlinkSync(testDir, join(testDir, 'a', 'loop'), 'dir')
      // Broken symlink: stat fails, entry must be skipped.
      symlinkSync(join(testDir, 'gone'), join(testDir, 'broken'), 'file')

      const files = await findAllPackageJsonFilesAsync(testDir)

      expect(files).toEqual([join(testDir, 'package.json')])
    })

    describe('links', () => {
      let repo: string
      let outside: string
      const linksOutside: string[] = []

      const write = (path: string) => {
        mkdirSync(dirname(join(testDir, path)), { recursive: true })
        writeFileSync(join(testDir, path), '{}')
      }
      const scan = async (root = repo) => {
        linksOutside.length = 0
        const files = await findAllPackageJsonFilesAsync(root, [], 10, undefined, {
          onLinkOutside: (path) => linksOutside.push(path),
        })
        return files.map((file) => relative(root, file).replaceAll('\\', '/')).sort()
      }

      beforeEach(() => {
        repo = join(testDir, 'repo')
        outside = join(testDir, 'repo-2')
        write('repo/package.json')
        write('repo/packages/a/package.json')
        write('repo-2/package.json')
        write('repo-2/packages/b/package.json')
      })

      it.each([
        ['to a project beside the root', '', ['linked']],
        ['to a folder of packages', 'packages', ['linked']],
        ['to the folder that holds the root', '..', ['linked']],
        ['to a folder without a package', 'docs', []],
      ])('does not follow one %s', async (_, target, named) => {
        write('repo-2/docs/index.json')
        symlinkSync(join(outside, target), join(repo, 'linked'), 'junction')

        expect(await scan()).toEqual(['package.json', 'packages/a/package.json'])
        expect(linksOutside).toEqual(named)
      })

      it('tells of each one in the folders it reads, with where it leads', async () => {
        const link = (target: string, path: string) => {
          mkdirSync(dirname(join(repo, path)), { recursive: true })
          symlinkSync(target, join(repo, path), 'junction')
        }
        link(join(repo, 'packages'), 'all')
        link(join(repo, 'packages', 'a'), 'apps/web/build')
        link(outside, 'theirs')
        link(join(repo, 'nowhere'), 'broken')
        // Not of the project.
        link(join(repo, 'packages', 'a'), 'node_modules/a')
        link(join(repo, 'packages'), 'packages/a/node_modules')
        symlinkSync(repo, join(testDir, 'shortcut'), 'junction')

        const real = realpathSync.native(testDir)
        const shown = (path: string) => relative(real, path).replaceAll('\\', '/')
        for (const root of [repo, join(testDir, 'shortcut')]) {
          const links: string[] = []
          await findAllPackageJsonFilesAsync(root, ['^all$'], 10, undefined, {
            onLink: ({ path, target }) => links.push(`${shown(path)} to ${shown(target)}`),
          })
          expect(links.sort()).toEqual([
            'repo/all to repo/packages',
            'repo/apps/web/build to repo/packages/a',
            'repo/broken to repo/broken',
            'repo/theirs to repo-2',
          ])
        }
      })

      it('needs nobody to name them to', async () => {
        symlinkSync(outside, join(repo, 'linked'), 'junction')
        expect(await findAllPackageJsonFilesAsync(repo)).toHaveLength(2)
      })

      it('follows those that stay inside, also below a root that is a link', async () => {
        write('repo/build/generated/package.json')
        symlinkSync(join(repo, 'build', 'generated'), join(repo, 'packages', 'z'), 'junction')
        symlinkSync(repo, join(testDir, 'shortcut'), 'junction')
        const found = ['package.json', 'packages/a/package.json', 'packages/z/package.json']

        expect(await scan()).toEqual(found)
        expect(await scan(join(testDir, 'shortcut'))).toEqual(found)
        expect(linksOutside).toEqual([])
      })

      it('counts a package once, under its own path when that is scanned', async () => {
        // Found before the folder that it leads to.
        symlinkSync(join(repo, 'packages'), join(repo, 'all'), 'junction')
        symlinkSync(join(repo, 'packages', 'a'), join(repo, 'a'), 'junction')
        expect(await scan()).toEqual(['package.json', 'packages/a/package.json'])
      })

      it('names a package that only links lead to by the first of them', async () => {
        write('repo/build/generated/package.json')
        // Found long after the other.
        mkdirSync(join(repo, 'apps', 'web', 'src'), { recursive: true })
        const target = join(repo, 'build', 'generated')
        symlinkSync(target, join(repo, 'apps', 'web', 'src', 'z'), 'junction')
        symlinkSync(target, join(repo, 'b'), 'junction')
        expect(await scan()).toEqual([
          'apps/web/src/z/package.json',
          'package.json',
          'packages/a/package.json',
        ])
      })

      // Windows lets only administrators link files.
      it.skipIf(process.platform === 'win32')('treats a linked package.json alike', async () => {
        for (const dir of ['copy', 'copy-2', 'theirs']) mkdirSync(join(repo, dir))
        write('repo/build/package.json')
        symlinkSync('../packages/a/package.json', join(repo, 'copy', 'package.json'))
        symlinkSync('../build/package.json', join(repo, 'copy-2', 'package.json'))
        symlinkSync(join(outside, 'package.json'), join(repo, 'theirs', 'package.json'))

        expect(await scan()).toEqual([
          'copy-2/package.json',
          'package.json',
          'packages/a/package.json',
        ])
        expect(linksOutside).toEqual(['theirs/package.json'])
      })
    })

    it('resolves to an empty list for a vanished root (async)', async () => {
      await expect(findAllPackageJsonFilesAsync(join(testDir, 'no-such-dir'))).resolves.toEqual([])
    })

    it('skips an unreadable subdirectory (async)', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      mkdirSync(join(testDir, 'locked'))
      chmodSync(join(testDir, 'locked'), 0o000)

      try {
        await expect(findAllPackageJsonFilesAsync(testDir)).resolves.toEqual([
          join(testDir, 'package.json'),
        ])
      } finally {
        chmodSync(join(testDir, 'locked'), 0o755)
      }
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'names each folder that it cannot list',
      async () => {
        mkdirSync(join(testDir, 'sub', 'locked'), { recursive: true })
        mkdirSync(join(testDir, 'open'))
        chmodSync(join(testDir, 'sub', 'locked'), 0o000)
        const unreadable: Array<[string, string]> = []
        try {
          await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
            onUnreadableDir: (path, reason) => unreadable.push([path, reason]),
          })
        } finally {
          chmodSync(join(testDir, 'sub', 'locked'), 0o755)
        }

        expect(unreadable).toEqual([[join(testDir, 'sub', 'locked'), 'EACCES']])
      }
    )

    // Such a folder lists what is in it, but nothing below it can be reached. Of a name beyond
    // ASCII the real path is asked for first, and that already fails.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each(['inner', 'innér'])(
      'names a folder below one that it can list but not enter: %s',
      async (name) => {
        mkdirSync(join(testDir, 'ro', name), { recursive: true })
        chmodSync(join(testDir, 'ro'), 0o400)
        const unreadable: Array<[string, string]> = []
        try {
          await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
            onUnreadableDir: (path, reason) => unreadable.push([path, reason]),
          })
        } finally {
          chmodSync(join(testDir, 'ro'), 0o755)
        }

        expect(unreadable).toEqual([[join(testDir, 'ro', name), 'EACCES']])
      }
    )

    it('says nothing of a folder that is gone when it comes to it', async () => {
      mkdirSync(join(testDir, 'gone'))
      const unreadable: string[] = []

      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onUnreadableDir: (path) => unreadable.push(path),
        readFolder: async (folder) => {
          if (folder.endsWith('gone')) {
            rmSync(folder, { recursive: true })
            return null
          }
          return readFolder(folder)
        },
      })

      expect(unreadable).toEqual([])
    })

    it('names a folder whose listing failed once', async () => {
      mkdirSync(join(testDir, 'busy'))
      const unreadable: string[] = []

      await findAllPackageJsonFilesAsync(testDir, [], 10, undefined, {
        onUnreadableDir: (path, reason) => unreadable.push(`${path}: ${reason}`),
        readFolder: async (folder) => (folder.endsWith('busy') ? null : readFolder(folder)),
      })

      expect(unreadable).toEqual([`${join(testDir, 'busy')}: the listing failed`])
    })

    it('rejects the scan when the progress callback throws mid-run', async () => {
      writeFileSync(join(testDir, 'package.json'), JSON.stringify({ name: 'root' }))
      // Enough directories that BOTH the forced 10th and 20th progress reports
      // fire (outside the root '.' report). With every directory in flight at
      // once, both reports throw: the first rejection fails the scan, the
      // second exercises the already-failed path.
      for (let i = 0; i < 25; i++) {
        mkdirSync(join(testDir, `pkg-${i}`))
      }

      await expect(
        findAllPackageJsonFilesAsync(
          testDir,
          [],
          10,
          (dir) => {
            if (dir !== '.') {
              throw new Error('progress boom')
            }
          },
          { concurrency: 64 }
        )
      ).rejects.toThrow('progress boom')
    })
  })
})

import {
  chmodSync,
  promises as fsPromises,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findAllPackageJsonFilesAsync } from '../../../../src/shared/fs'
import { readFolder, sharedFolderReader } from '../../../../src/shared/fs/folders'
import { compareManifestPaths } from '../../../../src/shared/manifest-order'
import { findMembers } from '../../../../src/shared/workspace'

/**
 * The walk takes short cuts: it asks the disk for a real path only where a link makes that
 * necessary, and does nothing with files. What it finds, and what it says on the way, has to be what
 * a walk without any of that comes to.
 */

const posixOnly = process.platform === 'win32'
// Root reads what nobody may read.
const asRoot = process.getuid?.() === 0

let root: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-walk-')))
})

afterEach(() => {
  vi.restoreAllMocks()
  unlock(root)
  rmSync(root, { recursive: true, force: true })
})

function unlock(folder: string): void {
  chmodSync(folder, 0o755)
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.isDirectory()) unlock(join(folder, entry.name))
  }
}

const folder = (path: string) => mkdirSync(join(root, path), { recursive: true })
const file = (path: string, content = '{}') => {
  folder(join(path, '..'))
  writeFileSync(join(root, path), content)
}
const link = (to: string, from: string) => {
  folder(join(from, '..'))
  const target = join(root, to)
  const isFile = statSync(target, { throwIfNoEntry: false })?.isFile()
  symlinkSync(target, join(root, from), isFile ? 'file' : 'junction')
}

/** Numbers that look random, but are the same for the same seed. */
function randomFrom(seed: number) {
  let state = seed * 7919 + 13
  const next = () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
  for (let i = 0; i < 5; i++) next()
  return {
    chance: (share: number) => next() < share,
    below: (count: number) => Math.floor(next() * count),
    pick: <T>(all: T[]) => all[Math.floor(next() * all.length)],
  }
}

const NAMES = ['a', 'b', 'packages', 'dist', 'lib', 'node_modules', '__tests__', '.hidden', 'é x']

/** A project of up to 25 folders in `top`/repo, with links in every direction. */
function randomTree(seed: number, top: string) {
  const { chance, below, pick } = randomFrom(seed)
  const repo = join(top, 'repo')
  const outside = join(top, 'theirs')
  mkdirSync(join(outside, 'deep'), { recursive: true })
  writeFileSync(join(outside, 'package.json'), '{}')
  mkdirSync(repo)
  const folders = ['.']
  for (let i = below(22) + 3; i > 0; i--) {
    const path = join(chance(0.4) ? folders[folders.length - 1] : pick(folders), pick(NAMES))
    mkdirSync(join(repo, path), { recursive: true })
    folders.push(path)
  }
  for (const path of folders) {
    if (chance(0.55)) {
      writeFileSync(join(repo, path, chance(0.05) ? 'Package.json' : 'package.json'), '{}')
    }
    if (chance(0.2)) writeFileSync(join(repo, path, 'index.ts'), '')
  }
  for (let i = below(chance(0.5) ? 8 : 2); i > 0; i--) {
    const at = join(repo, pick(folders), pick(['l', 'm', 'a', 'package.json', 'lib', '.l']))
    const target = pick([
      join(repo, pick(folders)),
      join(repo, pick(folders), 'package.json'),
      join(repo, pick(folders), 'l'),
      repo,
      outside,
      join(outside, 'package.json'),
      join(repo, 'nowhere'),
    ])
    try {
      const isFile = statSync(target, { throwIfNoEntry: false })?.isFile()
      symlinkSync(target, at, isFile ? 'file' : 'junction')
    } catch {
      // The name is taken.
    }
  }
  if (!posixOnly && !asRoot && chance(0.3)) {
    for (let i = below(2) + 1; i > 0; i--) {
      const path = join(repo, pick(folders.slice(1)))
      try {
        chmodSync(path, pick([0o000, 0o400, 0o300]))
      } catch {
        // Under a folder that is locked already.
      }
    }
  }
  return {
    repo,
    excludes: chance(0.4) ? [pick(['^a', 'b$', '^packages/b(?:/|$)', 'A', '^packages/.+'])] : [],
    maxDepth: chance(0.3) ? below(4) : 10,
    scanDirs: chance(0.3) ? [pick(['dist', 'lib', '.hidden', 'node_modules'])] : [],
  }
}

type Tree = ReturnType<typeof randomTree>

const SKIPPED = ['node_modules', 'dist', 'build', 'coverage', 'out', 'lib', 'es', 'esm', 'cjs']

/** The scan without any short cut, one folder after the other. */
async function plainWalk({ repo, excludes, maxDepth, scanDirs }: Tree) {
  const log = { found: [] as string[], progress: [] as string[], outside: [] as string[] }
  const posix = (path: string) => path.split(sep).join('/')
  const realOf = (path: string) => fsPromises.realpath(path).catch(() => null)
  const listed = new Set<string>()
  const counted = new Set<string>()
  const queue: [string, number][] = [[repo, 0]]
  const links: { path: string; depth: number; isDirectory: boolean }[] = []
  let folders = 0
  const add = (path: string, real: string) => {
    if (counted.has(real)) return
    counted.add(real)
    log.found.push(path)
  }
  const visit = async (dir: string, depth: number) => {
    const real = await realOf(dir)
    if (depth > maxDepth || real === null || listed.has(real)) return
    listed.add(real)
    if (++folders === 1 || folders % 10 === 0) {
      log.progress.push(`${relative(repo, dir) || '.'} ${log.found.length}`)
    }
    const entries = await fsPromises.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(dir, entry.name)
      const inRepo = posix(relative(repo, path))
      if (excludes.some((pattern) => new RegExp(pattern, 'i').test(inRepo))) continue
      const target = await (entry.isSymbolicLink() ? fsPromises.stat(path) : entry)
      const isDirectory = target.isDirectory()
      if (isDirectory) {
        const skips = entry.name.startsWith('.') || entry.name.startsWith('__')
        if ((skips || SKIPPED.includes(entry.name)) && !scanDirs.includes(entry.name)) continue
      } else if (entry.name !== 'package.json' || !target.isFile()) continue
      if (entry.isSymbolicLink()) links.push({ path, depth: depth + 1, isDirectory })
      else if (isDirectory) queue.push([path, depth + 1])
      else add(path, join(real, entry.name))
    }
  }
  const all = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await visit(...next)
  }
  await all()
  const inOrder = () => links.sort((a, b) => a.path.localeCompare(b.path, 'en')).shift()
  for (let next = inOrder(); next; next = inOrder()) {
    const real = (await realOf(next.path)) as string
    const way = relative(repo, real)
    if (way === '..' || way.startsWith(`..${sep}`)) {
      // What leads out of the project here is a folder with a package.json, or one.
      log.outside.push(posix(relative(repo, next.path)))
    } else if (next.isDirectory) {
      queue.push([next.path, next.depth])
      await all()
    } else add(next.path, real)
  }
  return log
}

/** A link that leads nowhere is passed over, and the plain walk doesn't try. */
const survives = (walk: Promise<unknown>) =>
  walk.then(
    () => true,
    () => false
  )

describe('the scan on random trees', () => {
  it('says what a plain walk says, in the same order', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0)
    let compared = 0
    let found = 0
    for (let seed = 1; seed <= 250; seed++) {
      const top = join(root, `seed-${seed}`)
      mkdirSync(top)
      const tree = randomTree(seed, top)
      const expected = plainWalk(tree)
      if (!(await survives(expected))) continue
      const { found: manifests, progress, outside } = await expected

      const log = { found: [] as string[], progress: [] as string[], outside: [] as string[] }
      const list = await findAllPackageJsonFilesAsync(
        tree.repo,
        tree.excludes,
        tree.maxDepth,
        (current, count) => log.progress.push(`${current} ${count}`),
        {
          scanDirs: tree.scanDirs,
          concurrency: 1,
          onPackageJson: (path) => log.found.push(path),
          onLinkOutside: (path) => log.outside.push(path),
        }
      )

      // Of the folders that lead out, only those with a package.json are named.
      const named = outside.filter((path) => log.outside.includes(path))
      expect({ seed, ...log }).toEqual({ seed, found: manifests, progress, outside: named })
      expect(list).toEqual([...manifests].sort(compareManifestPaths))
      // And the same whatever the order that the disk answers in.
      expect(
        await findAllPackageJsonFilesAsync(tree.repo, tree.excludes, tree.maxDepth, undefined, {
          scanDirs: tree.scanDirs,
        })
      ).toEqual(list)
      compared++
      found += list.length
    }
    expect(compared).toBeGreaterThan(100)
    expect(found).toBeGreaterThan(200)
  })
})

describe("the members of a '**' workspace", () => {
  it('are every folder with a package.json, links and all, also when the listings are shared', async () => {
    file('package.json', JSON.stringify({ workspaces: ['**'] }))
    for (const path of ['a', 'a/b', 'dist/c', 'lib/d', 'e/f/g/h']) file(`${path}/package.json`)
    file('upper/Package.json')
    file('.hidden/x/package.json')
    file('a/node_modules/y/package.json')
    for (const path of ['empty/inner', 'src']) folder(path)
    link('dist/c', 'linked')
    const expected = ['a', 'a/b', 'dist/c', 'e/f/g/h', 'lib/d', 'linked', 'upper']

    const shared = sharedFolderReader()
    const [alone, first, second] = await Promise.all([
      findMembers(root, 'npm'),
      findMembers(root, 'npm', undefined, undefined, shared),
      findMembers(root, 'npm', undefined, undefined, shared),
    ])

    for (const members of [alone, first, second]) {
      expect(members.map((path) => relative(root, path).split(sep).join('/'))).toEqual(expected)
    }
  })
})

describe('a folder that two links lead to', () => {
  it('is the member by the same one, whatever the disk answers first', async () => {
    file('package.json', JSON.stringify({ workspaces: ['**'] }))
    file('.store/package.json')
    link('.store', 'a/one')
    link('.store', 'z/two')

    for (const slow of ['a', 'z']) {
      const members = await findMembers(root, 'npm', undefined, undefined, async (path) => {
        if (path === join(root, slow)) await new Promise((resolve) => setTimeout(resolve, 20))
        return readFolder(path)
      })

      expect(members).toEqual([join(root, 'a', 'one')])
    }
  })
})

/**
 * exFAT and FAT32 give a name with an accent out of readdir in two characters and out of realpath
 * in one. A disk here keeps a name as it is, so realpath is made to answer like theirs.
 */
describe('a disk that writes a name in two ways', () => {
  const asRead = 'cafe\u0301'

  const composing = (fails = '') => {
    const original = fsPromises.realpath.bind(fsPromises)
    vi.spyOn(fsPromises, 'realpath').mockImplementation((async (path: string) => {
      if (fails && path.endsWith(fails)) throw new Error('EPERM')
      return (await original(path)).normalize('NFC')
    }) as typeof fsPromises.realpath)
  }

  it('does not make two packages of one that a link leads to', async () => {
    file('package.json')
    file(`${asRead}/inner/package.json`)
    link(asRead, 'linked')
    composing()

    const found = await findAllPackageJsonFilesAsync(root)

    expect(found).toEqual([join(root, 'package.json'), join(root, asRead, 'inner', 'package.json')])
  })

  it('passes over such a folder without a real path, as any other', async () => {
    file('package.json')
    file(`${asRead}/package.json`)
    composing(asRead)

    expect(await findAllPackageJsonFilesAsync(root)).toEqual([join(root, 'package.json')])
  })
})

describe('readFolder', () => {
  it('passes on the folders, the links and the package.json, in any case', async () => {
    for (const path of ['src', 'Package.json.d']) folder(path)
    for (const path of ['index.ts', 'README.md', 'Package.JSON', 'package.jsonc']) file(path)
    link('index.ts', 'link.ts')

    const names = (await readFolder(root))?.map(({ name }) => name).sort()

    expect(names).toEqual(['Package.JSON', 'Package.json.d', 'link.ts', 'src'])
  })

  it('says of a folder that it cannot read it', async () => {
    expect(await readFolder(join(root, 'none'))).toBeNull()
  })

  it('keeps a listing for one more who asks, once a second walk is announced', async () => {
    const read = sharedFolderReader()
    const names = async () => (await read(root))?.map(({ name }) => name)

    expect(await names()).toEqual([])
    folder('one')
    // Nobody said that another walk comes: the disk is asked again.
    expect(await names()).toEqual(['one'])
    read.keep?.()
    expect(await names()).toEqual(['one'])
    folder('two')
    read.keep?.()
    // The second one gets what the first one read, and then it is let go of.
    expect(await names()).toEqual(['one'])
    expect(await names()).toEqual(['one', 'two'])
  })
})

describe('what the scan asks the disk for', () => {
  it('is no real path for a folder that is no link', async () => {
    for (let i = 0; i < 20; i++) file(`packages/p${i}/src/deep/package.json`)
    const realpath = vi.spyOn(fsPromises, 'realpath')

    expect(await findAllPackageJsonFilesAsync(root)).toHaveLength(20)

    // That of the folder it starts in.
    expect(realpath.mock.calls.map(([path]) => path)).toEqual([root])
  })

  it('sorts thousands of links no more often than it has to', async () => {
    file('target/index.ts', '')
    for (let i = 0; i < 300; i++) link('target', `links/l${i}`)
    const compare = vi.spyOn(String.prototype, 'localeCompare')

    await findAllPackageJsonFilesAsync(root)

    expect(compare.mock.calls.length).toBeLessThan(300 * 20)
  })

  it.skipIf(posixOnly)('follows no link that has no real path', async () => {
    file('shared/package.json')
    link('shared', 'away')
    link('shared/package.json', 'aaa/package.json')
    const original = fsPromises.realpath.bind(fsPromises)
    vi.spyOn(fsPromises, 'realpath').mockImplementation((async (path: string) => {
      if (path.endsWith('away') || path.endsWith(join('aaa', 'package.json'))) {
        throw new Error('EPERM')
      }
      return original(path)
    }) as typeof fsPromises.realpath)

    const found = await findAllPackageJsonFilesAsync(root, ['^shared'])

    // The linked file counts under the path it was found by.
    expect(found).toEqual([join(root, 'aaa', 'package.json')])
  })

  it.skipIf(posixOnly || asRoot)(
    'counts a folder it cannot list, not one it cannot enter',
    async () => {
      for (let i = 0; i < 8; i++) folder(`listed/f${i}`)
      folder('shut')
      chmodSync(join(root, 'shut'), 0o000)
      // Its folders are listed with it, but nothing gets into them.
      chmodSync(join(root, 'listed'), 0o400)
      vi.spyOn(Date, 'now').mockReturnValue(0)
      const progress: string[] = []

      await findAllPackageJsonFilesAsync(root, [], 10, (current) => progress.push(current), {
        concurrency: 1,
      })

      // The root, `listed` and `shut`: nowhere near ten.
      expect(progress).toEqual(['.'])
    }
  )
})

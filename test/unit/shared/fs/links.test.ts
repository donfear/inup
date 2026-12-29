import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findLinks, pathsThrough } from '../../../../src/shared/fs/links'

// A disk answers in any order it likes: ext4 by a hash of the names.
const disk = vi.hoisted(() => ({ isBackwards: false }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const readdirSync = (...args: Parameters<typeof fs.readdirSync>) => {
    const entries = fs.readdirSync(...args) as unknown[]
    return disk.isBackwards ? entries.reverse() : entries
  }
  return { ...fs, readdirSync }
})

let root = ''
const shown = (path: string) => path.slice(root.length + 1).replaceAll('\\', '/')

function link(path: string, target: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  mkdirSync(join(root, target), { recursive: true })
  symlinkSync(join(root, target), join(root, path), 'junction')
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-links-')))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('findLinks', () => {
  it('finds them in every folder, sorted, and looks behind none', () => {
    link('b/deep/er', 'src/b')
    link('a', 'src/a')
    link('src/a/inner', 'src/c')
    writeFileSync(join(root, 'b', 'file'), '')
    link('node_modules/a', 'src/a')
    link('b/node_modules/a', 'src/a')
    link('.git/a', 'src/a')

    expect(findLinks(root).map(({ path, target }) => [shown(path), shown(target)])).toEqual([
      ['a', 'src/a'],
      ['b/deep/er', 'src/b'],
      ['src/a/inner', 'src/c'],
    ])
  })

  it('puts them in the order of their paths, whatever order the disk answers in', () => {
    for (const path of ['b', 'c/x', 'a', 'c/a']) link(path, `src/${path}`)
    disk.isBackwards = true
    try {
      // Without this the test would pass by luck.
      expect(readdirSync(root).indexOf('b')).toBeGreaterThan(-1)
      expect(findLinks(root).map(({ path }) => shown(path))).toEqual(['a', 'b', 'c/a', 'c/x'])
    } finally {
      disk.isBackwards = false
    }
  })

  it('stays out of folders on request', () => {
    link('packages/a', 'src/a')
    link('other/a', 'src/a')
    const found = findLinks(root, (folder) => shown(folder) !== 'other')
    expect(found.map(({ path }) => shown(path))).toEqual(['packages/a'])
  })

  it('finds none in a folder that is not there', () => {
    expect(findLinks(join(root, 'nothing'))).toEqual([])
  })
})

describe('pathsThrough', () => {
  it('leads to a folder by each link to it, or to one around it', () => {
    link('packages/a', 'src/a')
    link('packages/all', 'src')
    link('packages/b', 'src/b')
    const paths = pathsThrough(findLinks(root), join(root, 'src', 'a'))
    expect(paths.map(({ path, link }) => [shown(path), shown(link)])).toEqual([
      ['packages/a', 'packages/a'],
      ['packages/all/a', 'packages/all'],
    ])
  })

  it('leaves out links to a folder that holds them', () => {
    link('packages/a/up', '.')
    link('src/self', 'src')
    expect(pathsThrough(findLinks(root), join(root, 'src'))).toEqual([])
  })
})

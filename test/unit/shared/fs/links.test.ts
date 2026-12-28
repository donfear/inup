import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findLinks, pathsThrough } from '../../../../src/shared/fs/links'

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

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { publish } from '../../lab/evidence.mts'

// The lab does not run on Windows, where the address of this remote would be a path with backslashes.
describe.skipIf(process.platform === 'win32')('publish', () => {
  let root: string
  const git = (directory: string, ...args: string[]) =>
    execFileSync('git', args, { cwd: join(root, directory), encoding: 'utf8' }).trim()

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-evidence-'))
    mkdirSync(join(root, 'lab', 'inup.git'), { recursive: true })
    git('lab/inup.git', 'init', '--quiet', '--bare')
    git('.', 'clone', '--quiet', join(root, 'lab', 'inup.git'), 'work')
    for (const [key, value] of [
      ['user.name', 'Lab'],
      ['user.email', 'lab@example.test'],
    ]) {
      git('work', 'config', key, value)
    }
    writeFileSync(join(root, 'work', 'code.txt'), 'code')
    git('work', 'add', '.')
    git('work', 'commit', '--quiet', '-m', 'first')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const picture = (name: string, text: string) => {
    writeFileSync(join(root, name), text)
    return join(root, name)
  }

  it('puts pictures on a branch of their own and leaves the checkout alone', () => {
    writeFileSync(join(root, 'work', 'code.txt'), 'work in progress')
    const before = [git('work', 'status', '--porcelain'), git('work', 'rev-parse', 'HEAD')]
    const urls = publish(join(root, 'work'), 'install', { 'a.png': picture('a.png', 'one') })
    const commit = git('lab/inup.git', 'rev-parse', 'lab-media')
    expect(urls).toEqual({
      'a.png': `https://raw.githubusercontent.com/lab/inup/${commit}/install/a.png`,
    })
    expect(git('lab/inup.git', 'show', 'lab-media:install/a.png')).toBe('one')
    expect(git('lab/inup.git', 'ls-tree', '-r', '--name-only', 'lab-media')).toBe('install/a.png')
    expect([git('work', 'status', '--porcelain'), git('work', 'rev-parse', 'HEAD')]).toEqual(before)
  })

  it('keeps the pictures of earlier pull requests, from other clones too', () => {
    publish(join(root, 'work'), 'install', { 'a.png': picture('a.png', 'one') })
    git('.', 'clone', '--quiet', join(root, 'lab', 'inup.git'), 'other')
    git('other', 'config', 'user.name', 'Lab')
    git('other', 'config', 'user.email', 'lab@example.test')
    publish(join(root, 'other'), 'scan', { 'b.png': picture('b.png', 'two') })
    expect(git('lab/inup.git', 'ls-tree', '-r', '--name-only', 'lab-media').split('\n')).toEqual([
      'install/a.png',
      'scan/b.png',
    ])
  })

  it('throws when it can not push', () => {
    git('work', 'remote', 'set-url', 'origin', join(root, 'nowhere.git'))
    expect(() =>
      publish(join(root, 'work'), 'install', { 'a.png': picture('a.png', 'one') })
    ).toThrow()
  })
})

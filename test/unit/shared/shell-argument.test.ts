import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { shellArgument } from '../../../src/shared/shell-argument'

const NAMES = [
  'react',
  '@babel/core',
  '@babel/*',
  'eslint-*',
  '*-loader',
  'JSONStream',
  'lodash.merge',
  'under_score',
  'a?c',
  '~tilde',
  '7zip-bin',
  '1kb',
  '2.0',
  '@scope/-dash',
  '@s/~x.y_z-1',
]

/** What a shell runs, expands or reads as something else, in at least one of the four. */
const UNSAFE = [
  '$(touch pwned)',
  '`touch pwned`',
  '$HOME',
  '%PATH%',
  '!!',
  'a"b',
  'a" & touch pwned & "',
  "o'brien",
  'back\\slash',
  'trailing\\',
  'a b',
  'a;b',
  'a|b',
  'a&b',
  'a>b',
  '<a',
  'a^b',
  '(a)',
  '{a,b}',
  '[a]',
  '#a',
  'a\nb',
  'a\rb',
  'a\u0000b',
  'a\u200bb',
  'naïve',
  '',
  // inup would take these for options.
  '-',
  '--no-verify',
  '--target',
]

describe('shellArgument', () => {
  it('leaves plain names alone and quotes the others', () => {
    expect(NAMES.slice(0, 4).map(shellArgument)).toEqual([
      'react',
      '"@babel/core"',
      '"@babel/*"',
      '"eslint-*"',
    ])
  })

  it.each(UNSAFE)('has no safe way to write %j', (text) => {
    expect(shellArgument(text)).toBeUndefined()
  })

  describe('read back by a real shell', () => {
    let dir: string
    const script = () => join(dir, 'print.cjs')
    const line = NAMES.map(shellArgument).join(' ')

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), 'inup-shell-'))
      writeFileSync(join(dir, 'print.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)))')
      // For * and ? to match, if they were not quoted.
      for (const file of ['eslint-x', 'x-loader', 'abc']) writeFileSync(join(dir, file), '')
    })
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    const available = (shell: string) => spawnSync(shell, ['-c', 'exit 0']).status === 0
    // bash on a Windows machine may be anything, or lead to another system.
    const shells = process.platform === 'win32' ? ['pwsh'] : ['bash', 'zsh', 'pwsh']

    it('sh, or cmd on Windows', () => {
      const { stdout } = spawnSync(`node "${script()}" ${line}`, {
        cwd: dir,
        shell: true,
        encoding: 'utf-8',
      })
      expect(JSON.parse(stdout)).toEqual(NAMES)
      expect(readdirSync(dir)).toHaveLength(4)
    })

    it.each(shells.filter(available))('%s', { timeout: 60_000 }, (shell) => {
      const { stdout } = spawnSync(shell, ['-c', `node "${script()}" ${line}`], {
        cwd: dir,
        encoding: 'utf-8',
      })
      expect(JSON.parse(stdout)).toEqual(NAMES)
    })
  })
})

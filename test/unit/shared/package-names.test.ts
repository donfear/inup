import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { comparePackageNames, isPackageName } from '../../../src/shared/package-names'

describe('comparePackageNames', () => {
  const inOrder = ['@a/z', '@b/a', 'chalk', 'hono', 'JSONStream', 'zod']

  it('has scoped packages first, then goes by name', () => {
    expect([...inOrder].reverse().sort(comparePackageNames)).toEqual(inOrder)
  })

  it('puts two different names in the same order wherever they start', () => {
    // Nothing between them for the rules of a language, which pass over a character without a width.
    expect(comparePackageNames('a\u200bb', 'ab')).toBe(-comparePackageNames('ab', 'a\u200bb'))
    expect(comparePackageNames('a\u200bb', 'ab')).not.toBe(0)
    expect(comparePackageNames('ab', 'ab')).toBe(0)
  })
})

describe('comparePackageNames, against the English rules of ICU', () => {
  /** The order as ICU gives it: what inup showed before it left ICU alone. */
  const byIcu = (a: string, b: string): number =>
    Number(b.startsWith('@')) - Number(a.startsWith('@')) ||
    a.localeCompare(b, 'en') ||
    Number(a > b) - Number(a < b)

  /** Every character of a name, those of old names included. */
  const CHARACTERS = [
    ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~@/!'()*",
  ]

  /** The same names on every run. */
  function madeUpNames(count: number): string[] {
    let state = 1
    const below = (limit: number) => {
      state = (state * 48271) % 2147483647
      return state % limit
    }
    // Few characters for some, so that names share starts and differ late, in case or length.
    const few = [...'aAbB01-._']
    const word = (from: string[]) =>
      Array.from({ length: 1 + below(8) }, () => from[below(from.length)]).join('')
    return Array.from({ length: count }, () => {
      const from = below(2) ? few : CHARACTERS
      const name = word(from)
      if (below(4) === 0) return `@${word(from)}/${name}`
      return name
    }).flatMap((name) => [
      name,
      `${name}${CHARACTERS[below(CHARACTERS.length)]}`,
      name.toUpperCase(),
    ])
  }

  const expectSameOrder = (names: string[]) => {
    const unique = [...new Set(names)]
    expect([...unique].sort(comparePackageNames)).toEqual([...unique].sort(byIcu))
  }

  it('puts every name of up to two characters where ICU puts it', () => {
    expectSameOrder(CHARACTERS.flatMap((a) => [a, ...CHARACTERS.map((b) => `${a}${b}`)]))
  })

  it('puts real names where ICU puts them', () => {
    const lockfile = readFileSync(join(__dirname, '../../../pnpm-lock.yaml'), 'utf8')
    const real = [...lockfile.matchAll(/^ {2}'?((?:@[^@/]+\/)?[^@'/ ]+)@\d/gm)].map((m) => m[1])
    expect(real.length).toBeGreaterThan(300)
    expectSameOrder([
      ...real,
      ...[
        'JSONStream',
        'jsonstream',
        'JSONPath',
        'jsonpath',
        'CSSselect',
        'css-select',
        'css_select',
      ],
      ...['lodash', 'lodash.merge', 'lodash-es', 'lodash_es', 'lodash2', 'lodash10', 'Lodash'],
      ...[
        "it's",
        'a(1)',
        'a!',
        'a*b',
        'a~b',
        '7zip-bin',
        '@types/node',
        '@types/Node',
        '@a/b',
        '@a-b/a',
      ],
    ])
  })

  it('puts made-up names where ICU puts them', () => {
    const names = madeUpNames(8000)
    expectSameOrder(names)
    // And each with itself and its neighbours, whatever a sort would have asked.
    for (const [i, a] of names.entries()) {
      for (const b of [a, names[i + 1] ?? a, names[(i * 7) % names.length]]) {
        expect(Math.sign(comparePackageNames(a, b)), `${a} ${b}`).toBe(Math.sign(byIcu(a, b)))
      }
    }
  })

  it('does not start ICU for the characters of npm names', () => {
    const asked = vi.spyOn(String.prototype, 'localeCompare')
    try {
      for (const a of CHARACTERS) comparePackageNames(`x${a}`, 'xy')
      expect(asked).not.toHaveBeenCalled()
    } finally {
      asked.mockRestore()
    }
  })

  it('gives the answer of ICU where the other character comes after the names differ', () => {
    // Marks that join the letter before them, what ICU passes over, and more.
    const others = [
      ...['\u00e9', '\u0301', '\u0338', '\u00b7', '\u0387', '\u00ad', '\u200b', '\u034f'],
      ...['\u0000', ' ', '+', '\u212a', '\u4e00', '\ud800', '\u{1f600}', '\uffff'],
    ]
    for (const other of others) {
      for (const character of CHARACTERS) {
        const odd = `p${character}${other}`
        for (const name of ['p', 'pa', 'pA', 'pm', 'pZ', 'p_', 'p9', `p${character}`, 'pzz']) {
          for (const [a, b] of [
            [odd, name],
            [name, odd],
          ]) {
            expect(Math.sign(comparePackageNames(a, b)), JSON.stringify([a, b])).toBe(
              Math.sign(byIcu(a, b))
            )
          }
        }
      }
    }
  })

  it('reads no further than where the names differ', () => {
    const asked = vi.spyOn(String.prototype, 'localeCompare')
    try {
      expect(comparePackageNames('ab\u00e9', 'zz')).toBeLessThan(0)
      expect(comparePackageNames('zz', 'ab\u00e9')).toBeGreaterThan(0)
      expect(comparePackageNames('ab', 'abz\u00e9')).toBeLessThan(0)
      expect(comparePackageNames('abz+', 'ab')).toBeGreaterThan(0)
      expect(asked).not.toHaveBeenCalled()
    } finally {
      asked.mockRestore()
    }
  })

  it.each([
    ['caf\u00e9', 'cafz'],
    ['a b', 'a-b'],
    ['a+b', 'a+c'],
    ['a\u200bb', 'ab'],
    ['ab\u00e9', 'ab'],
    ['a\n', 'a'],
    ['\u212a', 'k'],
    ['\u017f', 's'],
  ])('leaves %j and %j to ICU, in either order', (odd, name) => {
    const asked = vi.spyOn(String.prototype, 'localeCompare')
    try {
      for (const [a, b] of [
        [odd, name],
        [name, odd],
      ]) {
        expect(Math.sign(comparePackageNames(a, b))).toBe(Math.sign(byIcu(a, b)))
      }
      // Once by the function and once by the reference, for each of the two.
      expect(asked).toHaveBeenCalledTimes(4)
    } finally {
      asked.mockRestore()
    }
  })
})

describe('isPackageName', () => {
  it.each(['zod', '@types/node', 'lodash.merge', 'JSONStream', '7zip-bin', '@x/_y', 'a~b'])(
    'takes %s',
    (name) => expect(isPackageName(name)).toBe(true)
  )

  it.each([
    '',
    '.bin',
    '_private',
    '@scope',
    '@/a',
    'a/b',
    '@a/b/c',
    'a b',
    '$(id)',
    '@a/`id`',
    'a%b',
    'a*',
    'zo\u200bd',
    'zod\n',
    'n'.repeat(215),
  ])('refuses %j', (name) => expect(isPackageName(name)).toBe(false))
})

import { describe, expect, it } from 'vitest'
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

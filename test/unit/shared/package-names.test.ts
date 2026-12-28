import { describe, expect, it } from 'vitest'
import { isPackageName } from '../../../src/shared/package-names'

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

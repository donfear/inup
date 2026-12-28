import { describe, expect, it } from 'vitest'
import { quoted } from '../../../../src/features/headless/quoted-report'

const one = (field: string, text: string) =>
  (quoted({ [field]: text }, '/repo') as Record<string, string | undefined>)[field]

describe('quoted', () => {
  it('leaves words, versions and paths as they are', () => {
    const plain = {
      name: '@types/node',
      current: '>=1.2.3 <2.0.0',
      latest: '1.0.0-rc.1+build.5',
      range: '*',
      severity: 'high',
      catalog: 'react-18',
      nested: [{ version: '~0.3.1' }, 3, true, null, undefined],
    }
    expect(quoted(plain, '/repo')).toEqual(plain)
    expect(one('packageJsonPath', '/repo/packages/über_app/package.json')).toBe(
      'packages/über_app/package.json'
    )
    expect(one('packageJsonPath', '/package.json')).toBe('../package.json')
  })

  it.each([
    'two words',
    '1.',
    'a*b',
    '~~a~~',
    'www.example.com',
    'next@16.3.5',
    'src/__tests__',
    '_a_',
    '<b>',
    '<x >=1',
    '[a](b)',
    '',
  ])('quotes %j, in any field', (text) => {
    const shown = text === '' ? '(nothing visible)' : `\`${text}\``
    expect(one('fieldOfTheFuture', text)).toBe(shown)
  })

  it('shows what is hidden in a name, which stands for another package', () => {
    expect(one('name', 'zo\u200bd')).toBe('`zo\\u{200b}d`')
    expect(one('name', 'zod\n\u{e0041}')).toBe('`zod\\u{a}\\u{e0041}`')
    expect(one('name', 'a`b')).toBe('``a`b``')
    expect(one('name', 'a\u00a0b c')).toBe('`a\\u{a0}b c`')
  })

  it('never cuts a character in half', () => {
    const shown = one('title', `${'x'.repeat(198)}🎉🎉`)
    expect(shown).toBe(`\`${'x'.repeat(198)}…\``)
    expect(one('title', `${'x y'.repeat(66)}z`)).toBe(`\`${'x y'.repeat(66)}z\``)
    expect(one('name', `$${'n'.repeat(2000)}`)).toHaveLength(1002)
  })

  it('has addresses that are nothing else, or none', () => {
    const url = 'https://github.com/a/b/releases?q=1#v2'
    expect(one('url', url)).toBe(url)
    for (const other of [
      'javascript:alert(1)',
      'https://a.b/c d',
      'https://a.b/`c`',
      'https://a.b/)[c](d',
      'https://a.b/<c>',
      `https://a.b/${'c'.repeat(300)}`,
    ]) {
      expect(one('url', other), other).toBeUndefined()
    }
  })

  it('has ranges that are nothing else, or none', () => {
    expect(one('enginesNode', '^20.19.0  ||\n >=22')).toBe('^20.19.0 || >=22')
    for (const other of ['>=18 or so', '<x >=1', '', `1.0.0${' || 1.0.0'.repeat(200)}`]) {
      expect(one('enginesNode', other), other).toBeUndefined()
      expect(one('vulnerableVersions', other), other).toBe('')
    }
  })

  it('keeps a command on one line, whatever its length', () => {
    const command = `npm test -- ${'a '.repeat(200)}b`
    expect(one('verify', command)).toBe(`\`${command}\``)
    expect(one('revertedByVerify', 'npm test &&\n  npm run\tlint')).toBe(
      '`npm test && npm run lint`'
    )
  })

  it('keeps the lines of release notes', () => {
    expect(one('notes', '# A\n\n- b<!-- c -->')).toBe('# A\n\n- b')
  })

  it('takes no field for a method of objects', () => {
    expect(one('constructor', 'a b')).toBe('`a b`')
    expect(one('toString', 'a b')).toBe('`a b`')
  })
})

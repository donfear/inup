import { describe, expect, it } from 'vitest'
import { parseToml } from '../../../src/shared/toml'

describe('parseToml', () => {
  /** Tables have no prototype, so a key such as `constructor` is only there when it is written. */
  const read = (text: string) => JSON.parse(JSON.stringify(parseToml(text)))

  it('reads tables, dotted keys, comments and Windows line breaks', () => {
    expect(
      read(
        [
          '# a bunfig.toml',
          'smol = true',
          '',
          '[install] # packages',
          'registry = "https://npm.company.example/#main" # no comment before this one',
          '\tcache.dir = "~/.cache"',
          'cache . disable=false',
          '[install.scopes]',
          'acme = "https://acme.example"',
          '"@other" = "https://other.example"',
          "'single quotes' = ''",
          '[ test ]',
          'timeout = 5_000',
        ].join('\r\n')
      )
    ).toEqual({
      smol: 'true',
      install: {
        registry: 'https://npm.company.example/#main',
        cache: { dir: '~/.cache', disable: 'false' },
        scopes: {
          acme: 'https://acme.example',
          '@other': 'https://other.example',
          'single quotes': '',
        },
      },
      test: { timeout: 5000 },
    })
  })

  it.each([
    ['', {}],
    ['a = "x"', { a: 'x' }],
    ['a = "x" # no line break after this', { a: 'x' }],
    ['a.b.c = 1\na.b.d = 2', { a: { b: { c: 1, d: 2 } } }],
    ['[a]\nb = 1\n[a.c]\nd = 2', { a: { b: 1, c: { d: 2 } } }],
    ['[a.c]\nd = 2\n[a]\nb = 1', { a: { b: 1, c: { d: 2 } } }],
    // What Bun before 1.4 still takes.
    ['[a]\nb = 1\n[c]\n[a]\nd = 2', { a: { b: 1, d: 2 }, c: {} }],
    ['a = [1]\n[[a]]\nb = 2', { a: [1, { b: 2 }] }],
    ['constructor = 1\n__proto__ = 2', JSON.parse('{ "constructor": 1, "__proto__": 2 }')],
  ])('reads %j', (text, expected) => {
    expect(read(text)).toEqual(expected)
  })

  it.each([
    ['+604_800', 604800],
    ['-1.5e3', -1500],
    ['0x93A80', 604800],
    ['0o17', 15],
    ['0b101', 5],
    ['true', 'true'],
    ['inf', 'inf'],
    ['1979-05-27T07:32:00Z', '1979-05-27T07:32:00Z'],
    ['1979-05-27 07:32:00.5', '1979-05-27 07:32:00.5'],
    [String.raw`"\"\\\b\t\n\f\r\e\u00e9\U0001F600"`, '"\\\b\t\n\f\r\x1bé😀'],
    [String.raw`'C:\new\#1'`, String.raw`C:\new\#1`],
    ['"""\nfirst\n"second" \\\n   third"""', 'first\n"second" third'],
    ["'''\r\nfirst\\\n'second\n'''", "first\\\n'second\n"],
    ['""""quoted""""', '"quoted"'],
    ['[]', []],
    ['["a", \'b\', 1, [true]]', ['a', 'b', 1, ['true']]],
    ['[\n  "a", # one\n  # "b",\n  "c",\n]', ['a', 'c']],
    ['{}', {}],
    ['{ url = "u", token.value = "t" }', { url: 'u', token: { value: 't' } }],
    ['{\n  url = "u", # one\n  list = [1, 2],\n}', { url: 'u', list: [1, 2] }],
  ])('reads the value %j', (text, value) => {
    expect(read(`a = ${text}\nb = 1\n`)).toEqual({ a: value, b: 1 })
  })

  it('reads lists of tables', () => {
    expect(read('[a]\nb = 1\n[[c.d]]\nb = 2\n[[c.d]]\n[c.d.e]\nf = 3\n[a.g]')).toEqual({
      a: { b: 1, g: {} },
      c: { d: [{ b: 2 }, { e: { f: 3 } }] },
    })
  })

  it.each([
    ['a', 1],
    ['a = ', 1],
    ['a = "s3cret', 1],
    ['a = "s3cret\n"', 1],
    ['a = """s3cret\n', 1],
    ['\n\na = s3cret!', 3],
    ['a = 1 b = 2', 1],
    ['a = 1\n[b', 2],
    ['a = 1\n[[b]\n', 2],
    ['a = 1\n[a]\nb = 2', 2],
    ['a = 1\na.b = 2', 2],
    ['a = 1\na = 2', 2],
    ['a = {}\na = {}', 2],
    ['[a]\nb = 1\n[a]\nb = 2', 4],
    ['a = { b = 1, b = 2 }', 1],
    ['[a]\nb = 1\n[[a]]', 3],
    ['[a.b]\n[[a.b]]', 2],
    ['[[a]]\n[a]\nb = 1', 2],
    ['a = 1\n[[a]]', 2],
    ['a = [1\nb = 2', 1],
    ['a = { b = 1', 1],
    ['a = [1 # s3cret', 1],
    ['= 1', 1],
    ['a. = 1', 1],
  ])('refuses %j and names line %i, but not what is in it', (text, line) => {
    expect(() => parseToml(text)).toThrow(new SyntaxError(`line ${line} is not valid TOML`))
  })

  it('is not slowed down by a comment in a list that never ends', () => {
    const started = performance.now()
    expect(() => parseToml(`a = [1 ${'#'.repeat(50_000)}`)).toThrow('line 1')
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

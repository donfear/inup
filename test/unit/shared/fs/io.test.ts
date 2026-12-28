import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { debugLog } from '../../../../src/shared/debug-logger'
import {
  collectDependenciesAsync,
  readOptionalFile,
  readOptionalText,
  readPackageJson,
  replaceDependencyVersions,
  UnreadableFileError,
} from '../../../../src/shared/fs/io'

describe('replaceDependencyVersions', () => {
  const upgrade = (raw: string, versions: Record<string, string>, section = 'dependencies') =>
    replaceDependencyVersions(raw, section, new Map(Object.entries(versions)))

  it.each([
    ['2 spaces', '{\n  "dependencies": {\n    "a": "^1.0.0"\n  }\n}\n'],
    ['tabs, no last newline', '{\n\t"dependencies": {\n\t\t"a": "^1.0.0"\n\t}\n}'],
    ['CRLF', '{\r\n    "dependencies": {\r\n        "a": "^1.0.0"\r\n    }\r\n}\r\n'],
    ['mixed line endings', '{\r\n  "dependencies": {\n    "a": "^1.0.0"\r\n  }\n}\n'],
    ['a byte order mark', '\uFEFF{\n  "dependencies": { "a": "^1.0.0" }\n}\n'],
    ['one line', '{"dependencies":{"a":"^1.0.0"}}'],
    [
      'objects and lists on one line',
      '{\n  "files": ["x", "y"],\n  "dependencies": { "a": "^1.0.0" }\n}\n',
    ],
    ['spaces around the colon', '{ "dependencies" : { "a"  :\n "^1.0.0" , "b":"1" } }\n\n\n'],
    ['keys that look like numbers', '{"x":{"b":1,"2":1,"1":1},"dependencies":{"a":"^1.0.0"}}'],
    ['numbers and escapes', '{"n":1.50e3,"s":"\\u00e9\\/","dependencies":{"a":"^1.0.0"}}'],
  ])('changes nothing but the version in a file with %s', (_, raw) => {
    expect(upgrade(raw, { a: '^2.0.0' })).toEqual({
      content: raw.replace('^1.0.0', '^2.0.0'),
      missing: [],
    })
  })

  it('changes several versions of different lengths', () => {
    const raw = '{"dependencies":{"a":"1","b":"^1.0.0","@s/c":"~1.0.0","d":"1"}}'
    expect(upgrade(raw, { '@s/c': '~1.20.300', a: '10.0.0', b: '2' }).content).toBe(
      '{"dependencies":{"a":"10.0.0","b":"2","@s/c":"~1.20.300","d":"1"}}'
    )
  })

  it('leaves the same name alone everywhere else', () => {
    const elsewhere =
      '"a":"1","devDependencies":{"a":"1"},"x":{"dependencies":{"a":"1"}},"l":["a",{"a":"1"}],'
    expect(
      upgrade(`{${elsewhere}"dependencies":{"a":"1","nested":{"a":"1"}}}`, { a: '2' }).content
    ).toBe(`{${elsewhere}"dependencies":{"a":"2","nested":{"a":"1"}}}`)

    const after = elsewhere.slice(0, -1)
    expect(upgrade(`{"dependencies":{"a":"1"},${after}}`, { a: '2' }).content).toBe(
      `{"dependencies":{"a":"2"},${after}}`
    )
  })

  it('is not misled by brackets, quotes and backslashes inside strings', () => {
    const scripts = String.raw`"scripts":{"x":"echo \"{ [ \\\" } \\"},`
    expect(upgrade(`{${scripts}"dependencies":{"a":"1"}}`, { a: '2' }).content).toBe(
      `{${scripts}"dependencies":{"a":"2"}}`
    )
  })

  it('finds a name and a section written with escapes', () => {
    expect(upgrade(String.raw`{"dep\u0065ndencies":{"\u0061":"1"}}`, { a: '2' }).content).toBe(
      String.raw`{"dep\u0065ndencies":{"\u0061":"2"}}`
    )
  })

  // Every JSON parser inup and the package managers use takes the last one.
  it('changes the duplicate that counts', () => {
    expect(upgrade('{"dependencies":{"a":"1","a":"2"}}', { a: '3' }).content).toBe(
      '{"dependencies":{"a":"1","a":"3"}}'
    )
    expect(
      upgrade('{"dependencies":{"a":"1","b":"1"},"dependencies":{"a":"1"}}', { a: '3', b: '3' })
    ).toEqual({
      content: '{"dependencies":{"a":"1","b":"1"},"dependencies":{"a":"3"}}',
      missing: ['b'],
    })
  })

  it('names what the section no longer has, and writes the rest', () => {
    expect(upgrade('{"dependencies":{"a":"1","b":{"a":"1"}}}', { a: '2', b: '2', c: '2' })).toEqual(
      {
        content: '{"dependencies":{"a":"2","b":{"a":"1"}}}',
        missing: ['b', 'c'],
      }
    )
    for (const raw of ['{}', '[]', 'null', '{"dependencies":["a","1"]}', '{"dependencies":"a"}']) {
      expect(upgrade(raw, { a: '2' })).toEqual({ content: raw, missing: ['a'] })
    }
  })

  it('refuses a file that is not JSON', () => {
    expect(() => upgrade('{"dependencies":{"a":"1",}}', { a: '2' })).toThrow(SyntaxError)
  })
})

describe('reading a package.json with a UTF-8 byte order mark', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'inup-io-bom-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  const writeBomManifest = () => {
    const path = join(tempDir, 'package.json')
    writeFileSync(path, `\uFEFF${JSON.stringify({ name: 'bom', packageManager: 'pnpm@10.0.0' })}`)
    return path
  }

  it('parses it synchronously', () => {
    expect(readPackageJson(writeBomManifest())).toMatchObject({ name: 'bom' })
  })

  it('collects its dependencies and name', async () => {
    const localNames = new Set<string>()
    const onUnreadable = vi.fn()
    await collectDependenciesAsync(writeBomManifest(), localNames, onUnreadable)
    expect([...localNames]).toEqual(['bom'])
    expect(onUnreadable).not.toHaveBeenCalled()
  })

  it('still rejects a manifest that is malformed after the mark', () => {
    const path = join(tempDir, 'package.json')
    writeFileSync(path, '\uFEFF{malformed')
    expect(() => readPackageJson(path)).toThrow('Failed to read package.json')
  })
})

describe('collectDependenciesAsync', () => {
  it('collects dependencies from every type and declares none for a malformed file', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'inup-io-test-'))
    try {
      const good = join(tempDir, 'good')
      const bad = join(tempDir, 'bad')
      mkdirSync(good)
      mkdirSync(bad)
      writeFileSync(
        join(good, 'package.json'),
        JSON.stringify({
          dependencies: { alpha: '^1.0.0' },
          devDependencies: { beta: '~2.0.0' },
          peerDependencies: { gamma: '>=3' },
          optionalDependencies: { delta: '4.0.0' },
        })
      )
      writeFileSync(join(bad, 'package.json'), '{malformed')

      const deps = await collectDependenciesAsync(join(good, 'package.json'))

      expect(deps.map((d) => d.name).sort()).toEqual(['alpha', 'beta', 'delta', 'gamma'])
      expect(deps.find((d) => d.name === 'gamma')?.type).toBe('peerDependencies')
      expect(await collectDependenciesAsync(join(bad, 'package.json'))).toEqual([])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('skips dependency values that are not strings instead of crashing the scan', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'inup-io-test-'))
    const warnSpy = vi.spyOn(debugLog, 'warn').mockImplementation(() => {})
    try {
      const path = join(tempDir, 'package.json')
      writeFileSync(
        path,
        JSON.stringify({
          dependencies: { foo: null, alpha: '^1.0.0' },
          devDependencies: { bar: 1, baz: { version: '1.0.0' } },
        })
      )

      const deps = await collectDependenciesAsync(path)

      expect(deps.map((d) => d.name)).toEqual(['alpha'])
      expect(warnSpy).toHaveBeenCalledTimes(3)
      expect(warnSpy).toHaveBeenCalledWith(
        'DependencyCollector',
        expect.stringContaining(`skipping dependencies.foo in ${path}`)
      )
    } finally {
      warnSpy.mockRestore()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('collects dependencies from a manifest saved with a byte order mark', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'inup-io-test-'))
    try {
      const path = join(tempDir, 'package.json')
      writeFileSync(path, `\uFEFF${JSON.stringify({ dependencies: { alpha: '^1.0.0' } })}`)

      const deps = await collectDependenciesAsync(path)

      expect(deps).toEqual([
        { name: 'alpha', version: '^1.0.0', type: 'dependencies', packageJsonPath: path },
      ])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('collects the name of every manifest that has one into localNames', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { collectDependenciesAsync } = await import('../../../../src/shared/fs/io')

    const tempDir = mkdtempSync(join(tmpdir(), 'inup-io-test-'))
    try {
      const manifest = (dir: string, value: unknown) => {
        mkdirSync(join(tempDir, dir))
        writeFileSync(join(tempDir, dir, 'package.json'), JSON.stringify(value))
        return join(tempDir, dir, 'package.json')
      }
      const files = [
        manifest('utils', { name: '@org/utils', version: '1.0.0' }),
        manifest('unnamed', { dependencies: { alpha: '^1.0.0' } }),
      ]
      const localNames = new Set<string>()

      for (const file of files) await collectDependenciesAsync(file, localNames)

      expect([...localNames]).toEqual(['@org/utils'])
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('config files that need not exist', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inup-optional-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads the text without a byte order mark', () => {
    writeFileSync(join(dir, 'file'), '\uFEFFtext')
    expect(readOptionalText(join(dir, 'file'))).toBe('text')
    expect(readOptionalFile(join(dir, 'file'), 'text', (text) => text.length)).toBe(4)
  })

  it('has none where there is no file, or a folder', () => {
    writeFileSync(join(dir, 'file'), '')
    for (const path of [join(dir, 'missing'), join(dir, 'file', 'below'), dir]) {
      expect(readOptionalText(path)).toBeNull()
      expect(readOptionalFile(path, 'JSON', JSON.parse)).toBeNull()
    }
  })

  it('says why a file cannot be used, without a word of what is in it', () => {
    const file = join(dir, 'file')
    const failure = (read: () => unknown) => {
      try {
        read()
      } catch (error) {
        return error
      }
      return undefined
    }
    writeFileSync(file, Buffer.from('s3cret', 'utf16le'))
    expect(failure(() => readOptionalText(file))).toEqual(
      new UnreadableFileError(file, 'it is not UTF-8 text')
    )
    writeFileSync(file, 's3cret')
    expect(failure(() => readOptionalFile(file, 'JSON', JSON.parse))).toEqual(
      new UnreadableFileError(file, 'it is not valid JSON')
    )
  })

  it.skipIf(process.platform === 'win32')('names the error of the system', () => {
    // A link to itself fails for everybody, unlike a missing permission, which root doesn't need.
    const file = join(dir, 'loop')
    symlinkSync(file, file)
    expect(() => readOptionalText(file)).toThrow(`could not read ${file} (ELOOP)`)
  })
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstalledVersions } from '../../../src/shared/installed-versions'

describe('InstalledVersions', () => {
  let root: string
  const install = (path: string, content: unknown) => {
    const file = join(root, path, 'package.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const find = (name: string, manifest = 'packages/a/package.json', range = '>=0.0.1') =>
    new InstalledVersions().find(name, range, [join(root, manifest)])

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-installed-'))
    writeFileSync(join(root, 'package.json'), '{"workspaces":["packages/*"]}')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('takes the copy nearest to the manifest, as Node.js does', () => {
    install('node_modules/zod', { version: '3.0.0' })
    install('node_modules/@s/x', { version: '1.0.0' })
    install('packages/a/node_modules/zod', { version: '4.1.0' })

    expect(find('zod')).toBe('4.1.0')
    expect(find('zod', 'package.json')).toBe('3.0.0')
    expect(find('zod', 'packages/b/package.json')).toBe('3.0.0')
    expect(find('@s/x')).toBe('1.0.0')
  })

  it('is undefined for what is not installed, or has no version to speak of', () => {
    install('packages/a/node_modules/broken', '{')
    install('packages/a/node_modules/odd', { version: 'next\u001b[31m' })
    install('packages/a/node_modules/none', {})
    for (const name of ['absent', 'broken', 'odd', 'none']) expect(find(name)).toBeUndefined()
  })

  it("doesn't take another manifest's copy for one the range does not allow", () => {
    install('node_modules/zod', { version: '4.18.1' })

    expect(find('zod', 'packages/a/package.json', '4.17.15')).toBeUndefined()
    expect(find('zod', 'packages/a/package.json', '^4.17.15')).toBe('4.18.1')
    // Next to the manifest it is its own, whatever an override made of the range.
    expect(find('zod', 'package.json', '4.17.15')).toBe('4.18.1')

    install('node_modules/next', { version: '5.0.0-beta.2' })
    expect(find('next', 'packages/a/package.json', '>=4.0.0')).toBe('5.0.0-beta.2')
    expect(find('next', 'packages/a/package.json', '^4.0.0')).toBeUndefined()
  })

  it('takes no copy from outside of the project', () => {
    install('node_modules/zod', { version: '3.0.0' })
    // Two folders below somebody's node_modules, neither of which was ever installed.
    writeFileSync(join(root, 'package.json'), '{"name":"downloads"}')
    expect(find('zod', 'one/package.json')).toBeUndefined()
    expect(find('zod', 'one/two/package.json')).toBeUndefined()

    mkdirSync(join(root, 'one/packages/a'), { recursive: true })
    writeFileSync(join(root, 'one/pnpm-workspace.yaml'), 'packages: [packages/*]\n')
    expect(find('zod', 'one/packages/a/package.json')).toBeUndefined()
    install('one/node_modules/zod', { version: '3.1.0' })
    expect(find('zod', 'one/packages/a/package.json')).toBe('3.1.0')
  })

  it('has one version for several manifests only when each of them has it', () => {
    const inEach = (...members: string[]) =>
      new InstalledVersions().find(
        'zod',
        '^3.0.0',
        members.map((member) => join(root, `packages/${member}/package.json`))
      )
    install('packages/a/node_modules/zod', { version: '3.0.0' })
    install('packages/b/node_modules/zod', { version: '3.0.0' })
    install('packages/c/node_modules/zod', { version: '3.1.0' })

    expect(inEach('a', 'b')).toBe('3.0.0')
    expect(inEach('a', 'b', 'c')).toBeUndefined()
    expect(inEach('a', 'none')).toBeUndefined()
    expect(inEach('none', 'a')).toBeUndefined()
  })

  it('reads each copy once', () => {
    install('node_modules/zod', { version: '3.0.0' })
    const installed = new InstalledVersions()
    expect(installed.find('zod', '^3.0.0', [join(root, 'packages/a/package.json')])).toBe('3.0.0')
    rmSync(join(root, 'node_modules'), { recursive: true })
    expect(installed.find('zod', '^3.0.0', [join(root, 'packages/b/package.json')])).toBe('3.0.0')
  })
})

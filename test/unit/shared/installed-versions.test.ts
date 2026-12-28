import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstallPlaces } from '../../../src/shared/install-places'
import { InstalledVersions } from '../../../src/shared/installed-versions'
import { PackageManagerDetector } from '../../../src/shared/package-manager'

describe('InstalledVersions', () => {
  let root: string
  const install = (path: string, content: unknown) => {
    const file = join(root, path, 'package.json')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const installedVersions = () =>
    new InstalledVersions(new InstallPlaces(PackageManagerDetector.getInfo('npm'), { cwd: root }))
  const find = (name: string, manifest = 'packages/a/package.json', range = '>=0.0.1') =>
    installedVersions().find(name, range, [join(root, manifest)])

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-installed-'))
    writeFileSync(join(root, 'package.json'), '{"workspaces":["packages/*"]}')
    for (const name of ['a', 'b', 'c', 'none']) {
      mkdirSync(join(root, 'packages', name), { recursive: true })
    }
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

  it('takes no copy from a workspace that the project is not installed in', () => {
    install('node_modules/zod', { version: '3.0.0' })
    // A template that was never installed, and an example with a lockfile of its own.
    install('templates/a', { name: 'template' })
    install('examples/a', { name: 'example' })
    writeFileSync(join(root, 'examples/a/yarn.lock'), '')
    for (const folder of ['templates', 'examples']) {
      expect(find('zod', `${folder}/a/package.json`)).toBeUndefined()
      install(`${folder}/a/node_modules/zod`, { version: '3.1.0' })
      expect(find('zod', `${folder}/a/package.json`)).toBe('3.1.0')
    }
  })

  it('goes up from where a linked member really is, as Node.js does', () => {
    install('src/a', { name: 'a' })
    symlinkSync(join(root, 'src/a'), join(root, 'packages/linked'), 'junction')
    install('node_modules/zod', { version: '3.0.0' })
    install('packages/node_modules/left', { version: '1.0.0' })

    for (const manifest of ['src/a/package.json', 'packages/linked/package.json']) {
      expect(find('zod', manifest)).toBe('3.0.0')
      expect(find('left', manifest)).toBeUndefined()
      expect(find('zod', manifest, '^4.0.0')).toBeUndefined()
    }
  })

  it('takes no copy from above a project that a workspace beside it lists by a link', () => {
    install('node_modules/zod', { version: '3.0.0' })
    install('shared/a', { name: 'a' })
    install('site', { workspaces: ['libs/*'] })
    mkdirSync(join(root, 'site/libs'))
    symlinkSync(join(root, 'shared/a'), join(root, 'site/libs/a'), 'junction')
    expect(find('zod', 'shared/a/package.json')).toBeUndefined()
  })

  it('goes up to the outermost of the workspaces that have the project', () => {
    writeFileSync(join(root, 'package.json'), '{"workspaces":["packages/**"]}')
    writeFileSync(join(root, 'package-lock.json'), '{}')
    install('packages/in', { workspaces: ['a'] })
    writeFileSync(join(root, 'packages/in/package-lock.json'), '{}')
    install('packages/in/a', { name: 'a' })
    install('node_modules/zod', { version: '3.0.0' })
    expect(find('zod', 'packages/in/a/package.json')).toBe('3.0.0')
    install('packages/in/node_modules/zod', { version: '3.1.0' })
    expect(find('zod', 'packages/in/a/package.json')).toBe('3.1.0')
  })

  it('has one version for several manifests only when each of them has it', () => {
    const inEach = (...members: string[]) =>
      installedVersions().find(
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
    const installed = installedVersions()
    expect(installed.find('zod', '^3.0.0', [join(root, 'packages/a/package.json')])).toBe('3.0.0')
    rmSync(join(root, 'node_modules'), { recursive: true })
    expect(installed.find('zod', '^3.0.0', [join(root, 'packages/b/package.json')])).toBe('3.0.0')
  })
})

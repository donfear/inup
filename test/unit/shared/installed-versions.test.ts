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
  const find = (name: string, manifest = 'packages/a/package.json') =>
    new InstalledVersions().find(name, join(root, manifest))

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-installed-'))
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

  it('reads each copy once', () => {
    install('node_modules/zod', { version: '3.0.0' })
    const installed = new InstalledVersions()
    expect(installed.find('zod', join(root, 'packages/a/package.json'))).toBe('3.0.0')
    rmSync(join(root, 'node_modules'), { recursive: true })
    expect(installed.find('zod', join(root, 'packages/b/package.json'))).toBe('3.0.0')
  })
})

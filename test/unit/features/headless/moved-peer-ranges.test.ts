import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { describeMovedPeerRanges } from '../../../../src/features/headless/moved-peer-ranges'
import { makePackageInfo } from '../../../fixtures/package-info-factory'

describe('describeMovedPeerRanges', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'inup-moved-peers-'))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const write = (path: string, content: string | Record<string, unknown>) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  /** The file as it is after the upgrade. */
  const catalogs = (text: string) => write('pnpm-workspace.yaml', text)
  /** A catalog entry that was `^1.0.0` before it. */
  const entry = (name: string, catalog: string | undefined = 'default') =>
    makePackageInfo({ name, catalog, packageJsonPath: join(root, 'pnpm-workspace.yaml') })
  const member = (folder: string, peerDependencies: Record<string, string>, name?: string) =>
    write(`packages/${folder}/package.json`, { name, peerDependencies })

  it('names the packages for each entry that moved, five of them at most', async () => {
    catalogs('catalog:\n  one: ^1.5.0\n  two: ^2.0.0\n')
    member('1', { one: 'catalog:', two: 'catalog:default' }, '@demo/\u001b[2Jui')
    member('2', { one: 'catalog:' })
    for (const folder of ['3', '4', '5', '6', '7']) member(folder, { one: 'catalog:' }, folder)
    write('packages/8/package.json', { name: 'app', dependencies: { one: 'catalog:' } })

    expect(await describeMovedPeerRanges([entry('one'), entry('two')])).toBe(
      [
        'Warning: 2 pnpm catalog entries are also peer ranges, which moved with the upgrade:',
        '   - one ^1.0.0 → ^1.5.0, in @demo/ui, packages/2/package.json, 3, 4, 5 (+2 more)',
        '   - two ^1.0.0 → ^2.0.0, in @demo/ui',
        'To keep a peer range as it is, write it in that package.json instead of "catalog:".',
      ].join('\n')
    )
  })

  it('tells one catalog from another, and leaves out a peer range that has none', async () => {
    catalogs('catalog:\n  one: ^1.5.0\ncatalogs:\n  old:\n    one: ^1.0.0\n')
    member('own', { one: '^1.0.0' }, 'own')
    member('old', { one: 'catalog:old' }, 'old')
    expect(await describeMovedPeerRanges([entry('one')])).toBeNull()

    member('ui', { one: 'catalog:' }, 'ui')
    expect(await describeMovedPeerRanges([entry('one')])).toContain('→ ^1.5.0, in ui\n')
  })

  it('has nothing to say when no entry moved', async () => {
    member('ui', { one: 'catalog:' }, 'ui')
    expect(await describeMovedPeerRanges([])).toBeNull()
    expect(await describeMovedPeerRanges([makePackageInfo({ name: 'one' })])).toBeNull()
    // Put back, gone from the file, and a file that is gone.
    catalogs('catalog:\n  one: ^1.0.0\n')
    expect(await describeMovedPeerRanges([entry('one'), entry('two')])).toBeNull()
    rmSync(join(root, 'pnpm-workspace.yaml'))
    expect(await describeMovedPeerRanges([entry('one')])).toBeNull()
  })

  it('looks where the scan looked: --exclude, exclude and scanDirs count', async () => {
    catalogs('catalog:\n  one: ^1.5.0\n')
    member('ui', { one: 'catalog:' }, 'ui')
    member('lib', { one: 'catalog:' }, 'lib')
    const warn = (options: Parameters<typeof describeMovedPeerRanges>[1]) =>
      describeMovedPeerRanges([entry('one')], options)

    expect(await warn({ cwd: root })).toContain('in ui\n')
    expect(await warn({ cwd: root, scanDirs: ['lib'] })).toContain('in lib, ui\n')
    expect(await warn({ cwd: root, excludePatterns: ['^packages/ui'] })).toBeNull()
    expect(
      await warn({ cwd: root, configExclude: { dir: root, patterns: ['^packages/ui'] } })
    ).toBeNull()
    // These are paths from the directory inup was started in, which is another one here.
    const cwd = join(root, 'packages/lib')
    expect(await warn({ cwd, excludePatterns: ['^packages/ui'] })).toContain('in ui\n')
  })
})

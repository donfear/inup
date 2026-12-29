import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findPackageJson, isWithin, realFolder } from '../../../../src/shared/fs/paths'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'inup-paths-test-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('findPackageJson', () => {
  it('returns the package.json path when one exists', () => {
    writeFileSync(join(tempDir, 'package.json'), '{"name":"demo"}')

    expect(findPackageJson(tempDir)).toBe(join(tempDir, 'package.json'))
  })

  it('returns null when the directory has no package.json', () => {
    expect(findPackageJson(tempDir)).toBeNull()
  })
})

describe('isWithin', () => {
  it.each([
    ['repo', true],
    ['repo/packages/a', true],
    ['repo/..a', true],
    ['.', false],
    ['repo-2', false],
    ['other/repo', false],
  ])('%s: %s', (path, expected) => {
    expect(isWithin(join(tempDir, 'repo'), join(tempDir, path))).toBe(expected)
  })
})

describe('realFolder', () => {
  it('names the folder behind a link', () => {
    mkdirSync(join(tempDir, 'real'))
    symlinkSync(join(tempDir, 'real'), join(tempDir, 'link'), 'junction')

    const real = join(realpathSync.native(tempDir), 'real')
    expect(realFolder(join(tempDir, 'link'))).toBe(real)
    expect(realFolder(real)).toBe(real)
  })

  it('leaves a folder that is not there as it is', () => {
    expect(realFolder(join(tempDir, 'gone'))).toBe(join(tempDir, 'gone'))
  })
})

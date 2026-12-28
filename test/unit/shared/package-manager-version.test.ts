import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { majorVersion, yarnVersion } from '../../../src/shared/package-manager-version'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inup-version-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('majorVersion', () => {
  const major = (name: 'npm' | 'pnpm' | 'yarn') => majorVersion(dir, name)
  const declare = (packageManager: string) =>
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ packageManager }))

  it('reads it from packageManager, for the one that is named there', () => {
    declare('pnpm@10.28.1+sha512.abc')
    expect(major('pnpm')).toBe(10)
    expect(major('npm')).toBeUndefined()
    declare('pnpm')
    expect(major('pnpm')).toBeUndefined()
    writeFileSync(join(dir, 'package.json'), '{ "packageManager": "pnpm@10.28.1", }')
    expect(major('pnpm')).toBeUndefined()
  })

  it('tells Yarn 1 by its lockfile', () => {
    expect(major('yarn')).toBeUndefined()
    writeFileSync(join(dir, 'yarn.lock'), '# yarn lockfile v1\n')
    expect(major('yarn')).toBe(1)
    writeFileSync(join(dir, 'yarn.lock'), '__metadata:\n  version: 9\n')
    expect(major('yarn')).toBe(2)
    writeFileSync(join(dir, 'yarn.lock'), '# yarn lockfile v1\0')
    expect(major('yarn')).toBeUndefined()
    declare('yarn@1.22.22')
    expect(major('yarn')).toBe(1)
    expect(major('pnpm')).toBeUndefined()
  })
})

describe('yarnVersion', () => {
  it('is named by the nearest folder that knows it', () => {
    const inner = join(dir, 'packages', 'site')
    mkdirSync(inner, { recursive: true })
    writeFileSync(join(dir, 'yarn.lock'), '# yarn lockfile v1\n')
    expect(yarnVersion(inner)).toBe(1)
    // Yarn 2 and newer want an empty one to begin with, so it tells nothing.
    writeFileSync(join(inner, 'yarn.lock'), '')
    expect(yarnVersion(inner)).toBe(1)
    writeFileSync(join(inner, 'package.json'), '{"packageManager":"yarn@4.12.0"}')
    expect(yarnVersion(inner)).toBe(4)
    writeFileSync(join(inner, 'package.json'), 'null')
    expect(yarnVersion(inner)).toBe(1)
  })
})

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { usedVersion, yarnVersion } from '../../../src/shared/package-manager-version'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inup-version-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('usedVersion', () => {
  it('says nothing about a package.json that is broken', () => {
    writeFileSync(join(dir, 'package.json'), '{ "packageManager": "pnpm@10.28.1", }')
    expect(usedVersion(dir, 'pnpm')).toBeUndefined()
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

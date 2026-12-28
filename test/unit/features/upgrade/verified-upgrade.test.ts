import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { spawnSyncMock } = vi.hoisted(() => ({ spawnSyncMock: vi.fn() }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawnSync: spawnSyncMock }
})

import type { PackageUpgrader } from '../../../../src/features/upgrade/upgrader'
import { VerifiedUpgrade } from '../../../../src/features/upgrade/verified-upgrade'
import type { PackageUpgradeChoice } from '../../../../src/shared/types'

describe('VerifiedUpgrade', () => {
  let dir: string
  let manifest: string
  let lockfile: string
  let installed: Set<string>
  let upgrader: {
    upgradePackages: ReturnType<typeof vi.fn>
    reinstall: ReturnType<typeof vi.fn>
    filesWrittenBy: ReturnType<typeof vi.fn>
  }
  /** Names whose upgrade makes the verify command fail. */
  let breaking: Set<string>
  let log: ReturnType<typeof vi.spyOn>

  const choice = (name: string, packageJsonPath = manifest): PackageUpgradeChoice => ({
    name,
    packageJsonPath,
    dependencyType: 'dependencies',
    upgradeType: 'latest',
    targetVersion: '^2.0.0',
    currentVersionSpecifier: '^1.0.0',
  })

  const verified = (quiet?: boolean) =>
    new VerifiedUpgrade(upgrader as unknown as PackageUpgrader, {
      command: 'npm test',
      cwd: dir,
      quiet,
    })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'inup-verify-'))
    manifest = join(dir, 'package.json')
    lockfile = join(dir, 'package-lock.json')
    writeFileSync(manifest, 'before')
    writeFileSync(lockfile, 'lock before')
    installed = new Set()
    breaking = new Set()
    upgrader = {
      // Stands in for the real write + install: marks the packages installed and edits the files.
      upgradePackages: vi.fn(async (choices: PackageUpgradeChoice[]) => {
        for (const { name } of choices) installed.add(name)
        writeFileSync(manifest, `after ${[...installed].join(',')}`)
        writeFileSync(lockfile, 'lock after')
        return choices
      }),
      reinstall: vi.fn(async () => {
        installed = new Set(
          readFileSync(manifest, 'utf-8')
            .replace(/^(before|after ?)/, '')
            .split(',')
            .filter(Boolean)
        )
      }),
      filesWrittenBy: vi.fn((choices: PackageUpgradeChoice[]) => [
        ...new Set([...choices.map((c) => c.packageJsonPath), lockfile]),
      ]),
    }
    spawnSyncMock.mockReset().mockImplementation(() => ({
      status: [...installed].some((name) => breaking.has(name)) ? 1 : 0,
    }))
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    log.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('with the output captured', () => {
    const captured = () =>
      new VerifiedUpgrade(upgrader as unknown as PackageUpgrader, {
        command: 'npm test',
        cwd: dir,
        quiet: true,
        captureOutput: true,
      })
    let stderr: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => stderr.mockRestore())

    it('says nothing of a command that passes', async () => {
      spawnSyncMock.mockReturnValue({ status: 0, stdout: '300 tests pass', stderr: 'a warning' })

      await captured().run([choice('a')])

      const printed = stderr.mock.calls.join('\n')
      expect(printed).not.toContain('300 tests pass')
      expect(printed).not.toContain('a warning')
      // Never cut off or killed for printing a lot, which spawnSync does past 1 MB by default.
      expect(spawnSyncMock.mock.calls[0][1]).toMatchObject({
        stdio: ['inherit', 'pipe', 'pipe'],
        maxBuffer: Number.POSITIVE_INFINITY,
      })
    })

    it('shows the end of what a failing one printed, on both streams', async () => {
      spawnSyncMock
        .mockReturnValueOnce({ status: 0, stdout: 'before' })
        .mockReturnValueOnce({
          status: 1,
          stdout: `${'noise\n'.repeat(5000)}\u001b[31m1 test failed\u001b[39m\n`,
          stderr: 'TypeError: a is not a function\n',
        })
        .mockReturnValue({ status: 0 })

      await captured().run([choice('a')])

      const printed = stderr.mock.calls.join('\n')
      expect(printed).toContain('noise\n1 test failed\n')
      expect(printed).toContain('TypeError: a is not a function')
      expect(printed.length).toBeLessThan(4000)
    })

    it('shows it too when the command fails before upgrading', async () => {
      spawnSyncMock.mockReturnValue({ status: 1, stdout: '', stderr: 'no test specified' })

      await expect(captured().run([choice('a')])).rejects.toThrow('fails before upgrading')
      expect(stderr.mock.calls.join('\n')).toContain('no test specified')
    })

    it('survives a command that could not start', async () => {
      spawnSyncMock.mockReturnValue({ status: null, stdout: null, stderr: null })
      await expect(captured().run([choice('a')])).rejects.toThrow('fails before upgrading')
    })
  })

  it('keeps everything when the command passes with every upgrade', async () => {
    const result = await verified().run([choice('a'), choice('b')])

    expect(result).toEqual({
      kept: ['a', 'b'],
      reverted: [],
      installFailed: [],
      written: [choice('a'), choice('b')],
    })
    expect(upgrader.upgradePackages).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    expect(spawnSyncMock).toHaveBeenCalledWith(
      'npm test',
      expect.objectContaining({ cwd: dir, stdio: 'inherit', shell: true })
    )
    expect(readFileSync(manifest, 'utf-8')).toBe('after a,b')
  })

  it('retries one package at a time and reverts the ones that break it', async () => {
    breaking.add('b')

    const result = await verified().run([choice('a'), choice('b'), choice('c')])

    expect(result).toEqual({
      kept: ['a', 'c'],
      reverted: ['b'],
      installFailed: [],
      written: [choice('a'), choice('c')],
    })
    expect(readFileSync(manifest, 'utf-8')).toBe('after a,c')
    expect(readFileSync(lockfile, 'utf-8')).toBe('lock after')
    const lines = log.mock.calls.map(([line]) => String(line))
    expect(
      lines.some((line) => line.includes('Kept 2 upgrade(s) that pass `npm test`: a, c'))
    ).toBe(true)
    expect(lines.some((line) => line.includes('Reverted 1 that fail it: b'))).toBe(true)
  })

  it('retries a package in every manifest that declares it at once', async () => {
    const nested = join(dir, 'packages', 'x', 'package.json')
    mkdirSync(join(dir, 'packages', 'x'), { recursive: true })
    writeFileSync(nested, 'nested')
    breaking.add('b')

    const result = await verified().run([choice('a'), choice('b'), choice('a', nested)])

    expect(result).toEqual({
      kept: ['a'],
      reverted: ['b'],
      installFailed: [],
      written: [choice('a'), choice('a', nested)],
    })
    expect(upgrader.upgradePackages.mock.calls.map(([choices]) => choices)).toEqual([
      [choice('a'), choice('b'), choice('a', nested)],
      [choice('a'), choice('a', nested)],
      [choice('b')],
    ])
  })

  it('reverts a single package without retrying it, and removes a lockfile that was not there', async () => {
    rmSync(lockfile)
    breaking.add('a')

    const result = await verified().run([choice('a')])

    expect(result).toEqual({ kept: [], reverted: ['a'], installFailed: [], written: [] })
    expect(upgrader.upgradePackages).toHaveBeenCalledTimes(1)
    expect(spawnSyncMock).toHaveBeenCalledTimes(2)
    expect(upgrader.reinstall).toHaveBeenCalledWith([choice('a')])
    expect(existsSync(lockfile)).toBe(false)
    expect(readFileSync(manifest, 'utf-8')).toBe('before')
    const lines = log.mock.calls.map(([line]) => String(line))
    expect(lines.some((line) => line.includes('Retrying'))).toBe(false)
    expect(lines.some((line) => line.includes('Kept 0 upgrade(s) that pass `npm test`'))).toBe(true)
    expect(lines.some((line) => line.includes('Reverted 1 that fail it: a'))).toBe(true)
  })

  it('puts back every byte of a lockfile that is not text, whatever installing again does', async () => {
    const bytes = Buffer.from([0x23, 0xff, 0x00, 0xfe, 0x0a])
    writeFileSync(lockfile, bytes)
    breaking.add('a')
    upgrader.reinstall.mockImplementation(async () => {
      installed.clear()
      writeFileSync(lockfile, 'lock after installing again')
    })
    await verified().run([choice('a')])
    expect(readFileSync(lockfile)).toEqual(bytes)

    rmSync(lockfile)
    upgrader.reinstall.mockImplementation(async () => {
      writeFileSync(lockfile, 'half a lockfile')
      throw new Error('no network')
    })
    await expect(verified().run([choice('a')])).rejects.toThrow('no network')
    expect(existsSync(lockfile)).toBe(false)
    expect(readFileSync(manifest, 'utf-8')).toBe('before')
  })

  describe('when an install fails', () => {
    /** The names it fails with. */
    const failWith = (...names: string[]) =>
      upgrader.upgradePackages.mockImplementation(async (choices: PackageUpgradeChoice[]) => {
        writeFileSync(manifest, 'half-written')
        if (choices.some(({ name }) => names.includes(name))) throw new Error('install exited 1')
        for (const { name } of choices) installed.add(name)
        writeFileSync(manifest, `after ${[...installed].join(',')}`)
        return choices
      })
    const lines = () => log.mock.calls.map(([line]) => String(line))

    it('puts the upgrade back like one the command fails with, and says which it was', async () => {
      failWith('b')
      breaking.add('c')

      const result = await verified().run([choice('a'), choice('b'), choice('c')])

      expect(result).toEqual({
        kept: ['a'],
        reverted: ['b', 'c'],
        installFailed: ['b'],
        written: [choice('a')],
      })
      expect(readFileSync(manifest, 'utf-8')).toBe('after a')
      expect(lines().some((line) => line.includes('with b upgraded: install exited 1'))).toBe(true)
      expect(lines().some((line) => line.includes('Reverted 1 that fail it: c'))).toBe(true)
      expect(lines().some((line) => line.includes("Reverted 1 that can't be installed: b"))).toBe(
        true
      )
    })

    it('doesn’t blame the command when it never ran with the only upgrade', async () => {
      failWith('a')

      const result = await verified().run([choice('a')])

      expect(result).toEqual({ kept: [], reverted: ['a'], installFailed: ['a'], written: [] })
      expect(spawnSyncMock).toHaveBeenCalledTimes(1)
      expect(lines().join()).not.toContain('that fail it')
      expect(readFileSync(manifest, 'utf-8')).toBe('before')
    })
  })

  it('decides what is installed before the command can leave files behind', async () => {
    const order: string[] = []
    upgrader.filesWrittenBy.mockImplementation(() => {
      order.push('decide')
      return [manifest]
    })
    spawnSyncMock.mockImplementation(() => {
      order.push('command')
      return { status: 0 }
    })
    await verified().run([choice('a')])
    expect(order[0]).toBe('decide')
  })

  it('refuses to start when the command already fails', async () => {
    spawnSyncMock.mockReturnValue({ status: 1 })

    await expect(verified().run([choice('a')])).rejects.toThrow(
      "`npm test` fails before upgrading anything, so inup can't tell which upgrade breaks it. Make it pass first, or skip it with --no-verify."
    )
    expect(upgrader.upgradePackages).not.toHaveBeenCalled()
  })

  it('keeps stdout for --json in quiet mode', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await verified(true).run([choice('a')])

    expect(spawnSyncMock).toHaveBeenCalledWith(
      'npm test',
      expect.objectContaining({ cwd: dir, stdio: ['inherit', 2, 'inherit'], shell: true })
    )
    expect(log).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
})

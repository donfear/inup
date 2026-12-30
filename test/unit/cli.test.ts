import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  upgradeRunnerRun: vi.fn(),
  headlessRun: vi.fn(),
  loadProjectConfig: vi.fn(),
  readPackageManagerReleaseAge: vi.fn(),
  readInstallReleaseAge: vi.fn(),
  checkForUpdateAsync: vi.fn(),
  getGitWorkingTreeState: vi.fn(),
  promptForImmediateConfirmation: vi.fn(),
  upgradeRunnerOptions: [] as unknown[],
  headlessRunnerOptions: [] as unknown[],
  configureNativeCore: vi.fn(),
  openPicker: vi.fn(),
  listGlobalPackages: vi.fn(),
  writeGlobalManifest: vi.fn(),
}))

vi.mock('../../src/shared/global-packages', () => ({
  listGlobalPackages: mocks.listGlobalPackages,
  writeGlobalManifest: mocks.writeGlobalManifest,
}))

vi.mock('../../src/index', () => ({
  UpgradeRunner: class {
    constructor(options: unknown) {
      mocks.upgradeRunnerOptions.push(options)
    }
    run = mocks.upgradeRunnerRun
  },
}))

vi.mock('../../src/features/headless', () => ({
  HeadlessRunner: class {
    constructor(options: unknown) {
      mocks.headlessRunnerOptions.push(options)
    }
    run = mocks.headlessRun
  },
}))

vi.mock('../../src/shared/config', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...(actual as object),
    loadProjectConfig: mocks.loadProjectConfig,
  }
})

vi.mock('../../src/shared/registry/version-checker', () => ({
  checkForUpdateAsync: mocks.checkForUpdateAsync,
}))

vi.mock('../../src/shared/registry/rust-core', () => ({
  configureNativeCore: mocks.configureNativeCore,
}))

// Never the developer's own ~/.npmrc: a test that cares sets what the package manager says.
vi.mock('../../src/shared/release-age-config', () => ({
  readPackageManagerReleaseAge: mocks.readPackageManagerReleaseAge,
  readInstallReleaseAge: mocks.readInstallReleaseAge,
}))

vi.mock('../../src/shared/git', () => ({
  getGitWorkingTreeState: mocks.getGitWorkingTreeState,
}))

vi.mock('../../src/shared/terminal/terminal-input', () => ({
  TerminalInput: {
    promptForImmediateConfirmation: mocks.promptForImmediateConfirmation,
  },
}))

import { program, runCli } from '../../src/cli'
import { stripAnsi } from '../../src/shared/terminal/text'

// The dirty-tree preflight is an interactive-only concern; force a TTY on both ends (and clear
// $CI) so these tests exercise the interactive branch regardless of where the suite runs.
const originalIsTTY = process.stdout.isTTY
const originalStdinIsTTY = process.stdin.isTTY
const originalCI = process.env.CI
const setStdinTTY = (value: boolean | undefined) =>
  Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true })
const setInteractive = (interactive: boolean) => {
  setStdinTTY(interactive)
  Object.defineProperty(process.stdout, 'isTTY', { value: interactive, configurable: true })
}

afterEach(() => setStdinTTY(originalStdinIsTTY))

// The prompt is chalk-colored, so compare its visible text rather than the raw string.
const expectDirtyTreePrompt = () => {
  expect(mocks.promptForImmediateConfirmation).toHaveBeenCalledTimes(1)
  const [message, defaultValue] = mocks.promptForImmediateConfirmation.mock.calls[0]
  expect(stripAnsi(message)).toContain('Warning: dirty working tree. Proceed anyway? [y/N] ')
  expect(defaultValue).toBe(false)
}

describe('CLI git dirty preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInteractive(true)
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    // The runner starts its scan, then asks the CLI before it opens the picker.
    mocks.upgradeRunnerRun.mockImplementation(async (confirmStart: () => Promise<boolean>) => {
      if (await confirmStart()) mocks.openPicker()
    })
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }

  it('cancels before the picker opens when repo is dirty and user declines', async () => {
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.promptForImmediateConfirmation.mockResolvedValue(false)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(baseOptions)

    expectDirtyTreePrompt()
    expect(mocks.openPicker).not.toHaveBeenCalled()
    expect(stripAnsi(String(log.mock.calls[0][0]))).toBe('Upgrade cancelled.')
    // Nothing left in flight to hold the process open after a declined prompt.
    expect(mocks.checkForUpdateAsync).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('asks for a newer inup once the picker has drawn rows, not before', async () => {
    mocks.upgradeRunnerRun.mockImplementation(
      async (confirmStart: () => Promise<boolean>, onRowsShown: () => void) => {
        await confirmStart()
        await new Promise((resolve) => setImmediate(resolve))
        expect(mocks.checkForUpdateAsync).not.toHaveBeenCalled()
        onRowsShown()
        await new Promise((resolve) => setImmediate(resolve))
        expect(mocks.checkForUpdateAsync).toHaveBeenCalledTimes(1)
      }
    )

    await runCli(baseOptions)

    expect(mocks.checkForUpdateAsync).toHaveBeenCalledTimes(1)
  })

  it('asks after a second when no rows have come', async () => {
    vi.useFakeTimers()
    try {
      let end!: () => void
      mocks.upgradeRunnerRun.mockImplementation(async (confirmStart: () => Promise<boolean>) => {
        await confirmStart()
        await new Promise<void>((resolve) => {
          end = resolve
        })
      })
      const run = runCli(baseOptions)
      await vi.advanceTimersByTimeAsync(999)
      expect(mocks.checkForUpdateAsync).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.checkForUpdateAsync).toHaveBeenCalledTimes(1)
      end()
      await run
    } finally {
      vi.useRealTimers()
    }
  })

  it('continues when repo is dirty and user confirms', async () => {
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)

    await runCli(baseOptions)

    expectDirtyTreePrompt()
    expect(mocks.openPicker).toHaveBeenCalledTimes(1)
    expect(mocks.checkForUpdateAsync).toHaveBeenCalledTimes(1)
  })

  it('skips the warning for a clean repo', async () => {
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: false })

    await runCli(baseOptions)

    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.openPicker).toHaveBeenCalledTimes(1)
  })

  it('skips the warning outside git', async () => {
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })

    await runCli(baseOptions)

    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.openPicker).toHaveBeenCalledTimes(1)
  })

  it('treats Ctrl+C at the prompt as cancel', async () => {
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.promptForImmediateConfirmation.mockResolvedValue(false)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(baseOptions)

    expect(mocks.openPicker).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('starts the runner, and with it the scan, while git is still checking the tree', async () => {
    let settleGit!: (state: { isRepo: boolean; isDirty: boolean }) => void
    mocks.getGitWorkingTreeState.mockReturnValue(
      new Promise((resolve) => {
        settleGit = resolve
      })
    )
    let runnerStarted!: () => void
    const started = new Promise<void>((resolve) => {
      runnerStarted = resolve
    })
    mocks.upgradeRunnerRun.mockImplementation(async (confirmStart: () => Promise<boolean>) => {
      runnerStarted()
      if (await confirmStart()) mocks.openPicker()
    })

    const run = runCli(baseOptions)
    await started

    expect(mocks.getGitWorkingTreeState).toHaveBeenCalledWith(resolve('/repo'))
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    settleGit({ isRepo: true, isDirty: true })
    await run

    expectDirtyTreePrompt()
    expect(mocks.openPicker).toHaveBeenCalledTimes(1)
  })
})

describe('CLI headless routing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInteractive(true)
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    // A dirty repo to prove the preflight is skipped (would hang) on the headless path.
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  it('routes to runHeadless (and skips the TUI + dirty prompt) when not a TTY', async () => {
    setInteractive(false)

    await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10' })

    expect(mocks.headlessRun).toHaveBeenCalledWith({
      json: undefined,
      check: undefined,
      apply: undefined,
      // No target flag: the headless runner applies its own 'minor' default.
      target: undefined,
    })
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.getGitWorkingTreeState).not.toHaveBeenCalled()
  })

  it('routes to runHeadless when stdin is not a terminal (inup < /dev/null)', async () => {
    // The picker could never receive a key: it would open, then exit 0 once loading finished.
    setStdinTTY(false)

    await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10' })

    expect(mocks.headlessRun).toHaveBeenCalledTimes(1)
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
  })

  it.each(['1', 'true', 'TRUE'])(
    'routes to runHeadless when $CI is %s even in a TTY',
    async (ci) => {
      process.env.CI = ci

      await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10' })

      expect(mocks.headlessRun).toHaveBeenCalledTimes(1)
      expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
    }
  )

  // Create React App setups and some shell profiles export CI=false to opt out of CI behavior.
  it.each(['false', 'FALSE', '0', ''])(
    'opens the picker when $CI is %j, which is not a CI run',
    async (ci) => {
      process.env.CI = ci
      mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })

      await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10' })

      expect(mocks.upgradeRunnerRun).toHaveBeenCalledTimes(1)
      expect(mocks.headlessRun).not.toHaveBeenCalled()
    }
  )

  it('routes to runHeadless with json/check flags even in a TTY', async () => {
    await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10', json: true, check: true })

    expect(mocks.headlessRun).toHaveBeenCalledWith({
      json: true,
      check: true,
      apply: undefined,
      // No target flag: the headless runner applies its own 'minor' default.
      target: undefined,
    })
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
  })

  it('routes to runHeadless with apply/target even in a TTY', async () => {
    await runCli({
      dir: '/repo',
      exclude: '',
      ignore: '',
      maxDepth: '10',
      apply: true,
      target: 'latest',
    })

    expect(mocks.headlessRun).toHaveBeenCalledWith({
      json: undefined,
      check: undefined,
      apply: true,
      target: 'latest',
    })
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
  })
})

describe('CLI concurrency flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    setInteractive(true)
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }
  const runnerOptions = () => mocks.upgradeRunnerOptions[0] as { concurrency?: number }

  it('passes --concurrency through to the runner options', async () => {
    await runCli({ ...baseOptions, concurrency: '6' })
    expect(runnerOptions().concurrency).toBe(6)
  })

  it('leaves concurrency undefined when neither flag nor config sets it', async () => {
    await runCli(baseOptions)
    expect(runnerOptions().concurrency).toBeUndefined()
  })

  it('falls back to the .inuprc concurrency field', async () => {
    mocks.loadProjectConfig.mockReturnValue({ concurrency: 4 })
    await runCli(baseOptions)
    expect(runnerOptions().concurrency).toBe(4)
  })

  it('prefers the flag over the .inuprc field', async () => {
    mocks.loadProjectConfig.mockReturnValue({ concurrency: 4 })
    await runCli({ ...baseOptions, concurrency: '2' })
    expect(runnerOptions().concurrency).toBe(2)
  })

  describe('native core', () => {
    beforeEach(() => mocks.configureNativeCore.mockClear())

    // [label, flags, .inuprc, interactive, download allowed (null: core off)]
    it.each([
      ['on by default, downloading in interactive runs', {}, undefined, true, true],
      ['on by default in headless runs, without downloading', {}, undefined, false, false],
      [
        'on with --native, downloading even in headless runs',
        { native: true },
        undefined,
        false,
        true,
      ],
      [
        'on with "native": true in .inuprc, downloading even in headless runs',
        {},
        { native: true },
        false,
        true,
      ],
      ['off with --no-native despite .inuprc', { native: false }, { native: true }, true, null],
      ['off when .inuprc says false', {}, { native: false }, true, null],
    ] as const)('is %s', async (_label, flags, config, interactive, download) => {
      if (config) mocks.loadProjectConfig.mockReturnValue(config)
      setInteractive(interactive)
      await runCli({ ...baseOptions, ...flags })
      if (download === null) {
        expect(mocks.configureNativeCore).not.toHaveBeenCalled()
      } else {
        expect(mocks.configureNativeCore).toHaveBeenCalledWith({ enabled: true, download })
      }
    })
  })

  it.each(['0', 'abc', '99', '7.5'])('rejects invalid --concurrency %s', async (raw) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli({ ...baseOptions, concurrency: raw })).rejects.toThrow('process.exit')
    expect(exitSpy).toHaveBeenCalledWith(2)

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('CLI audit flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    mocks.headlessRunnerOptions.length = 0
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }

  it('audits by default in the picker and in headless runs', async () => {
    setInteractive(true)
    await runCli(baseOptions)
    await runCli({ ...baseOptions, json: true })

    expect(mocks.upgradeRunnerOptions[0]).toMatchObject({ audit: true })
    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ audit: true })
  })

  it('passes --no-audit to the picker', async () => {
    setInteractive(true)
    await runCli({ ...baseOptions, audit: false })

    expect(mocks.upgradeRunnerOptions[0]).toMatchObject({ audit: false })
  })

  it('passes --no-audit to headless runs', async () => {
    setInteractive(false)
    await runCli({ ...baseOptions, json: true, audit: false })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ audit: false })
  })
})

describe('CLI global packages', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    mocks.headlessRunnerOptions.length = 0
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.upgradeRunnerRun.mockImplementation(async (confirmStart: () => Promise<boolean>) => {
      if (await confirmStart()) mocks.openPicker()
    })
    mocks.listGlobalPackages.mockReturnValue({ typescript: '5.4.5' })
    mocks.writeGlobalManifest.mockReturnValue('/tmp/inup-global-x')
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }

  it('scans a manifest of the npm global packages, with no dirty-tree check', async () => {
    setInteractive(true)
    await runCli({ ...baseOptions, global: true })

    expect(mocks.listGlobalPackages).toHaveBeenCalledWith('npm')
    expect(mocks.writeGlobalManifest).toHaveBeenCalledWith({ typescript: '5.4.5' })
    expect(mocks.upgradeRunnerOptions[0]).toMatchObject({
      cwd: '/tmp/inup-global-x',
      packageManager: 'npm',
      global: true,
    })
    expect(mocks.getGitWorkingTreeState).not.toHaveBeenCalled()
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.openPicker).toHaveBeenCalledTimes(1)
  })

  it('lists them with the package manager named', async () => {
    setInteractive(false)
    await runCli({ ...baseOptions, global: true, packageManager: 'bun', json: true })

    expect(mocks.listGlobalPackages).toHaveBeenCalledWith('bun')
    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ packageManager: 'bun', global: true })
  })

  it('exits 2 when they cannot be listed', async () => {
    mocks.listGlobalPackages.mockImplementation(() => {
      throw new Error('Could not list global packages')
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli({ ...baseOptions, global: true })).rejects.toThrow('process.exit')
    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(stripAnsi(String(errorSpy.mock.calls[0][0]))).toBe('Could not list global packages')

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('CLI package filter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    mocks.headlessRunnerOptions.length = 0
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }

  it('checks every package when none is named', async () => {
    setInteractive(true)
    await runCli(baseOptions)

    expect(mocks.upgradeRunnerOptions[0]).toMatchObject({ onlyPackages: [] })
  })

  it('takes names and globs, comma-separated or not, once each', async () => {
    setInteractive(false)
    await runCli({
      ...baseOptions,
      json: true,
      packages: ['react', 'eslint-*, react-dom', 'react'],
    })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({
      onlyPackages: ['react', 'eslint-*', 'react-dom'],
    })
  })

  it('reads them as positional arguments', async () => {
    setInteractive(false)
    await program.parseAsync(['react', '@babel/*', '--json'], { from: 'user' })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ onlyPackages: ['react', '@babel/*'] })
  })

  it('falls back to `only` in .inuprc, and named packages replace it', async () => {
    mocks.loadProjectConfig.mockReturnValue({ only: ['@myco/*', ' ', 'react'] })
    setInteractive(false)
    await runCli({ ...baseOptions, json: true })
    await runCli({ ...baseOptions, json: true, packages: ['zod'] })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ onlyPackages: ['@myco/*', 'react'] })
    expect(mocks.headlessRunnerOptions[1]).toMatchObject({ onlyPackages: ['zod'] })
  })

  it("checks every package for '*', whatever .inuprc says", async () => {
    mocks.loadProjectConfig.mockReturnValue({ only: ['@myco/*'] })
    setInteractive(false)
    await runCli({ ...baseOptions, json: true, packages: ['react', '*'] })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ onlyPackages: [] })
  })

  it('leaves `only` in .inuprc out of -g, which is not the project', async () => {
    mocks.loadProjectConfig.mockReturnValue({ only: ['@myco/*'] })
    mocks.listGlobalPackages.mockReturnValue({ typescript: '5.4.5' })
    mocks.writeGlobalManifest.mockReturnValue('/tmp/inup-global-x')
    setInteractive(false)
    await runCli({ ...baseOptions, json: true, global: true })
    await runCli({ ...baseOptions, json: true, global: true, packages: ['typescript'] })

    expect(mocks.headlessRunnerOptions[0]).toMatchObject({ onlyPackages: [] })
    expect(mocks.headlessRunnerOptions[1]).toMatchObject({ onlyPackages: ['typescript'] })
  })
})

describe('CLI verify command', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    mocks.headlessRunnerOptions.length = 0
    delete process.env.CI
    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
    mocks.listGlobalPackages.mockReturnValue({})
    mocks.writeGlobalManifest.mockReturnValue('/tmp/inup-global-x')
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }
  const verifyOf = (runnerOptions: unknown[]) =>
    (runnerOptions.at(-1) as { verify?: string } | undefined)?.verify

  it('passes --verify to --apply', async () => {
    setInteractive(false)
    await runCli({ ...baseOptions, apply: true, verify: 'npm test' })

    expect(verifyOf(mocks.headlessRunnerOptions)).toBe('npm test')
  })

  it('passes --verify to the picker', async () => {
    setInteractive(true)
    await runCli({ ...baseOptions, verify: 'npm test' })

    expect(verifyOf(mocks.upgradeRunnerOptions)).toBe('npm test')
  })

  it('uses the command from .inuprc', async () => {
    setInteractive(false)
    mocks.loadProjectConfig.mockReturnValue({ verify: 'pnpm test' })

    await runCli({ ...baseOptions, apply: true })

    expect(verifyOf(mocks.headlessRunnerOptions)).toBe('pnpm test')
  })

  it('lets --verify override .inuprc', async () => {
    setInteractive(false)
    mocks.loadProjectConfig.mockReturnValue({ verify: 'pnpm test' })

    await runCli({ ...baseOptions, apply: true, verify: 'pnpm lint' })

    expect(verifyOf(mocks.headlessRunnerOptions)).toBe('pnpm lint')
  })

  it('skips the .inuprc command with --no-verify', async () => {
    setInteractive(true)
    mocks.loadProjectConfig.mockReturnValue({ verify: 'pnpm test' })

    await runCli({ ...baseOptions, verify: false })

    expect(verifyOf(mocks.upgradeRunnerOptions)).toBeUndefined()
  })

  it('leaves the .inuprc command out of -g, whose packages are not the project', async () => {
    setInteractive(false)
    mocks.loadProjectConfig.mockReturnValue({ verify: 'pnpm test' })

    await runCli({ ...baseOptions, apply: true, global: true })

    expect(verifyOf(mocks.headlessRunnerOptions)).toBeUndefined()
  })

  it.each([
    ['--json', { json: true }],
    ['--check', { check: true }],
    ['-g', { apply: true, global: true }],
  ])('exits 2 for --verify with %s, which it cannot check', async (_label, flags) => {
    setInteractive(false)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli({ ...baseOptions, ...flags, verify: 'npm test' })).rejects.toThrow(
      'process.exit'
    )
    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(mocks.headlessRun).not.toHaveBeenCalled()

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('CLI --agent flag', () => {
  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
  })

  it('prints a report in a terminal too, where inup would open the picker', async () => {
    vi.clearAllMocks()
    setInteractive(true)
    mocks.loadProjectConfig.mockReturnValue({})
    mocks.headlessRun.mockResolvedValue(undefined)

    await runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10', agent: true })

    expect(mocks.headlessRun).toHaveBeenCalledWith(expect.objectContaining({ agent: true }))
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
  })
})

describe('CLI --changelog flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInteractive(false)
    mocks.loadProjectConfig.mockReturnValue({})
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10', changelog: true }

  it.each([[['vite']], [['*']]])(
    'asks for release notes of the packages named: %s',
    async (packages) => {
      await runCli({ ...baseOptions, packages, json: true })
      expect(mocks.headlessRun).toHaveBeenCalledWith(expect.objectContaining({ changelog: true }))
    }
  )

  it.each([
    ['without a report to put them in', { packages: ['vite'] }, 'use it with --agent or --json'],
    ['without naming packages', { json: true }, 'name the packages'],
    ['when only the config file names them', { json: true, packages: [] }, 'name the packages'],
  ])('is an error %s', async (_case, options, message) => {
    mocks.loadProjectConfig.mockReturnValue({ only: ['vite'] })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli({ ...baseOptions, ...options })).rejects.toThrow('process.exit')
    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(errorSpy.mock.calls.join('\n')).toContain(message)
    expect(mocks.headlessRun).not.toHaveBeenCalled()

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('CLI max-depth flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setInteractive(false)
    mocks.loadProjectConfig.mockReturnValue({})
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
  })

  it.each(['abc', '-1'])(
    'rejects invalid --max-depth %s as an error, not as "updates exist"',
    async (raw) => {
      // Exit 1 means "updates exist" under --check, so a typo must not look like drift.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit')
      }) as never)

      await expect(
        runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: raw, check: true })
      ).rejects.toThrow('process.exit')
      expect(exitSpy).toHaveBeenCalledWith(2)
      expect(mocks.headlessRun).not.toHaveBeenCalled()

      errorSpy.mockRestore()
      exitSpy.mockRestore()
    }
  )
})

describe('CLI release-age cooldown flag', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.upgradeRunnerOptions.length = 0
    setInteractive(true)
    delete process.env.CI

    mocks.loadProjectConfig.mockReturnValue({})
    mocks.checkForUpdateAsync.mockResolvedValue(null)
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: false, isDirty: false })
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  const baseOptions = { dir: '/repo', exclude: '', ignore: '', maxDepth: '10' }
  const runnerOptions = () =>
    mocks.upgradeRunnerOptions[0] as {
      minimumReleaseAge?: number
      minimumReleaseAgeExclude?: string[]
    }

  it('is off — not merely absent — when neither flag nor config sets it', async () => {
    await runCli(baseOptions)
    expect(runnerOptions().minimumReleaseAge).toBe(0)
  })

  it('passes --minimum-release-age through to the runner options', async () => {
    await runCli({ ...baseOptions, minimumReleaseAge: '10080' })
    expect(runnerOptions().minimumReleaseAge).toBe(10080)
  })

  it('falls back to the .inuprc minimumReleaseAge field', async () => {
    mocks.loadProjectConfig.mockReturnValue({ minimumReleaseAge: 1440 })
    await runCli(baseOptions)
    expect(runnerOptions().minimumReleaseAge).toBe(1440)
  })

  it('prefers the flag over the .inuprc field', async () => {
    mocks.loadProjectConfig.mockReturnValue({ minimumReleaseAge: 1440 })
    await runCli({ ...baseOptions, minimumReleaseAge: '60' })
    expect(runnerOptions().minimumReleaseAge).toBe(60)
  })

  it('lets an explicit 0 disable a cooldown configured in .inuprc', async () => {
    // The escape hatch for "I know what I am doing, just this once". It only works
    // because the flag is checked for presence, not truthiness.
    mocks.loadProjectConfig.mockReturnValue({ minimumReleaseAge: 10080 })
    await runCli({ ...baseOptions, minimumReleaseAge: '0' })
    expect(runnerOptions().minimumReleaseAge).toBe(0)
  })

  it('takes the exclusion list from .inuprc only', async () => {
    mocks.loadProjectConfig.mockReturnValue({
      minimumReleaseAge: 1440,
      minimumReleaseAgeExclude: ['@myco/*'],
    })
    await runCli(baseOptions)
    expect(runnerOptions().minimumReleaseAgeExclude).toEqual(['@myco/*'])
  })

  describe('with a cooldown in the package manager config', () => {
    beforeEach(() => {
      mocks.readPackageManagerReleaseAge.mockReturnValue({
        minutes: 4320,
        exclude: ['webpack@5.102.1'],
        source: 'pnpm-workspace.yaml',
      })
    })
    afterEach(() => mocks.readPackageManagerReleaseAge.mockReset())

    it('uses it, with its exclusions next to the ones in the inup config', async () => {
      mocks.loadProjectConfig.mockReturnValue({ minimumReleaseAgeExclude: ['@myco/*'] })
      await runCli({ ...baseOptions, packageManager: 'pnpm' })
      expect(mocks.readPackageManagerReleaseAge).toHaveBeenCalledWith('pnpm', resolve('/repo'))
      expect(runnerOptions()).toMatchObject({
        minimumReleaseAge: 4320,
        minimumReleaseAgeExclude: ['webpack@5.102.1', '@myco/*'],
        minimumReleaseAgeSource: 'pnpm-workspace.yaml',
      })
    })

    it.each([
      [{ minimumReleaseAge: '60' }, {}, 60, '--minimum-release-age'],
      [{ minimumReleaseAge: '0' }, {}, 0, '--minimum-release-age'],
      [{}, { minimumReleaseAge: 1440 }, 1440, 'the inup config file'],
      [{}, { minimumReleaseAge: 0 }, 0, 'the inup config file'],
    ])('gives way to flag %j and config %j', async (flags, config, age, source) => {
      mocks.loadProjectConfig.mockReturnValue(config)
      await runCli({ ...baseOptions, ...flags })
      expect(mocks.readPackageManagerReleaseAge).not.toHaveBeenCalled()
      expect(runnerOptions()).toMatchObject({
        minimumReleaseAge: age,
        minimumReleaseAgeSource: source,
      })
      expect(runnerOptions().minimumReleaseAgeExclude).toBeUndefined()
    })

    describe('when the flag or the inup config sets another', () => {
      const install = { minutes: 4320, exclude: [], excludeSetting: { key: 'k', file: 'f' } }
      beforeEach(() => mocks.readInstallReleaseAge.mockReturnValue(install))
      afterEach(() => mocks.readInstallReleaseAge.mockReset())

      it.each([
        [{ minimumReleaseAge: '60' }, {}],
        [{}, { minimumReleaseAge: 1440 }],
      ])('still passes on what the install will hold back: %j, %j', async (flags, config) => {
        mocks.loadProjectConfig.mockReturnValue(config)
        await runCli({ ...baseOptions, ...flags, packageManager: 'yarn' })
        expect(mocks.readInstallReleaseAge).toHaveBeenCalledWith('yarn', resolve('/repo'))
        expect(runnerOptions().installReleaseAge).toEqual(install)
      })

      it.each([
        [{ minimumReleaseAge: '0' }, {}],
        [{}, { minimumReleaseAge: 0 }],
        [{}, {}],
      ])('does not ask without one: %j, %j', async (flags, config) => {
        mocks.loadProjectConfig.mockReturnValue(config)
        await runCli({ ...baseOptions, ...flags })
        expect(mocks.readInstallReleaseAge).not.toHaveBeenCalled()
        expect(runnerOptions().installReleaseAge).toBeUndefined()
      })

      it('passes nothing on when the package manager has no cooldown', async () => {
        mocks.readInstallReleaseAge.mockReturnValue(null)
        await runCli({ ...baseOptions, minimumReleaseAge: '60' })
        expect(runnerOptions().installReleaseAge).toBeUndefined()
      })
    })

    it('reads only the user-level config for global packages', async () => {
      mocks.listGlobalPackages.mockReturnValue({})
      mocks.writeGlobalManifest.mockReturnValue('/tmp/global')
      await runCli({ ...baseOptions, global: true })
      expect(mocks.readPackageManagerReleaseAge).toHaveBeenCalledWith('npm', null)
    })
  })

  it.each(['abc', '-1', '7.5', ''])(
    'refuses to run rather than silently disabling itself on --minimum-release-age %s',
    async (raw) => {
      // A typo'd window must never read as "no cooldown configured".
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
        throw new Error('process.exit')
      }) as never)

      await expect(runCli({ ...baseOptions, minimumReleaseAge: raw })).rejects.toThrow(
        'process.exit'
      )
      expect(exitSpy).toHaveBeenCalledWith(2)

      errorSpy.mockRestore()
      exitSpy.mockRestore()
    }
  )
})

describe('CLI invalid project config', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.CI

    mocks.checkForUpdateAsync.mockResolvedValue(null)
    // A dirty repo, to prove the interactive path fails before asking anything.
    mocks.getGitWorkingTreeState.mockResolvedValue({ isRepo: true, isDirty: true })
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    mocks.upgradeRunnerRun.mockResolvedValue(undefined)
    mocks.headlessRun.mockResolvedValue(undefined)
  })

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  it.each([
    ['interactive', true],
    ['headless', false],
  ])('exits 2 with the loader error instead of running (%s)', async (_label, interactive) => {
    // Running without the file's settings would silently drop e.g. a cooldown.
    setInteractive(interactive)
    mocks.loadProjectConfig.mockImplementationOnce(() => {
      throw new Error('Invalid config file /repo/.inuprc: Unexpected end of JSON input')
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli({ dir: '/repo', exclude: '', ignore: '', maxDepth: '10' })).rejects.toThrow(
      'process.exit'
    )

    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(stripAnsi(String(errorSpy.mock.calls[0][0]))).toBe(
      'Invalid config file /repo/.inuprc: Unexpected end of JSON input'
    )
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
    expect(mocks.headlessRun).not.toHaveBeenCalled()

    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })
})

describe('CLI --init', () => {
  let testDir: string

  const initOptions = () => ({
    dir: testDir,
    exclude: '',
    ignore: '',
    maxDepth: '10',
    init: true,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    setInteractive(true)
    delete process.env.CI
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    testDir = join(tmpdir(), `inup-cli-init-${process.pid}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(testDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
    Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
    if (originalCI === undefined) delete process.env.CI
    else process.env.CI = originalCI
  })

  it('creates inup.config.jsonc and runs neither the TUI nor the headless path', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    const written = readFileSync(join(testDir, 'inup.config.jsonc'), 'utf-8')
    expect(written).toContain('"$schema"')
    expect(written).toContain('"ignore"')
    expect(readdirSync(testDir)).toEqual(['inup.config.jsonc'])
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    expect(mocks.upgradeRunnerRun).not.toHaveBeenCalled()
    expect(mocks.headlessRun).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('asks before replacing and keeps the file when declined', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{"ignore": ["mine"]}')
    mocks.promptForImmediateConfirmation.mockResolvedValue(false)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    expect(mocks.promptForImmediateConfirmation).toHaveBeenCalledWith(
      expect.stringContaining('Write a fresh inup.config.jsonc and delete .inuprc?'),
      false
    )
    expect(readdirSync(testDir)).toEqual(['.inuprc'])
    expect(readFileSync(join(testDir, '.inuprc'), 'utf-8')).toBe('{"ignore": ["mine"]}')
    logSpy.mockRestore()
  })

  it('replaces the old config when the user confirms, saying what it deleted', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{"ignore": ["mine"]}')
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    expect(readdirSync(testDir)).toEqual(['inup.config.jsonc'])
    expect(readFileSync(join(testDir, 'inup.config.jsonc'), 'utf-8')).toContain('generated by inup')
    const output = logSpy.mock.calls.flat().join('\n')
    expect(output).toContain(`Deleted ${join(testDir, '.inuprc')}`)
    logSpy.mockRestore()
  })

  it('names every config file it would delete', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{}')
    writeFileSync(join(testDir, 'inup.config.json'), '{}')
    mocks.promptForImmediateConfirmation.mockResolvedValue(false)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    expect(mocks.promptForImmediateConfirmation).toHaveBeenCalledWith(
      expect.stringContaining('delete .inuprc, inup.config.json?'),
      false
    )
    logSpy.mockRestore()
  })

  it('asks to overwrite when inup.config.jsonc is the only config', async () => {
    writeFileSync(join(testDir, 'inup.config.jsonc'), '{"ignore": ["mine"]}')
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    expect(mocks.promptForImmediateConfirmation).toHaveBeenCalledWith(
      expect.stringContaining('Overwrite inup.config.jsonc with a fresh template?'),
      false
    )
    expect(readFileSync(join(testDir, 'inup.config.jsonc'), 'utf-8')).toContain('generated by inup')
    logSpy.mockRestore()
  })

  it('exits 2, touching nothing, when a config path is not a regular file', async () => {
    mkdirSync(join(testDir, '.inuprc'))
    mocks.promptForImmediateConfirmation.mockResolvedValue(true)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli(initOptions())).rejects.toThrow('process.exit')

    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(errorSpy.mock.calls.flat().join('\n')).toContain('is not a regular file')
    expect(readdirSync(testDir)).toEqual(['.inuprc'])
    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('refuses to overwrite without a TTY instead of clobbering', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{"ignore": ["mine"]}')
    setInteractive(false)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli(initOptions())).rejects.toThrow('process.exit')

    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(readFileSync(join(testDir, '.inuprc'), 'utf-8')).toBe('{"ignore": ["mine"]}')
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('refuses to overwrite when stdin is not a terminal, since nobody can answer', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{"ignore": ["mine"]}')
    setStdinTTY(false)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit')
    }) as never)

    await expect(runCli(initOptions())).rejects.toThrow('process.exit')

    expect(readFileSync(join(testDir, '.inuprc'), 'utf-8')).toBe('{"ignore": ["mine"]}')
    expect(mocks.promptForImmediateConfirmation).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('asks before overwriting when $CI is false', async () => {
    writeFileSync(join(testDir, '.inuprc'), '{"ignore": ["mine"]}')
    process.env.CI = 'false'
    mocks.promptForImmediateConfirmation.mockResolvedValue(false)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await runCli(initOptions())

    expect(mocks.promptForImmediateConfirmation).toHaveBeenCalledTimes(1)
    logSpy.mockRestore()
  })
})

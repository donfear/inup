import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  streamOutdatedPackages: vi.fn(),
  getOutdatedPackagesOnly: vi.fn(),
  hasPackageJson: vi.fn(),
  getCooldownDiagnostics: vi.fn(() => null),
  getUnreadableManifests: vi.fn(() => []),
  getUnreadableFolders: vi.fn(() => []),
  getSkippedDependencies: vi.fn(() => []),
  selectPackagesToUpgradeProgressive: vi.fn(),
  confirmUpgrade: vi.fn(),
  upgradePackages: vi.fn(),
  upgraderCtor: vi.fn(),
  verifiedCtor: vi.fn(),
  verifiedRun: vi.fn(),
  clearProgress: vi.fn(),
  detectPackageManager: vi.fn(),
  insertResolvedPackages: vi.fn(),
  prefetchSecurityAudit: vi.fn(),
  setCooldownHeldCount: vi.fn(),
  setCooldownUnsupported: vi.fn(),
  getUnauditedCount: vi.fn(() => 0),
  getDeclaredAudit: vi.fn<() => Promise<unknown>>(async () => null),
  stopSecurityAudit: vi.fn(),
  uiOptions: [] as unknown[],
  holdKeys: vi.fn(),
  releaseKeys: vi.fn(async () => {}),
  performanceTracker: {
    start: vi.fn(),
    setPackageManager: vi.fn(),
    mark: vi.fn(),
    snapshot: vi.fn(() => ({})),
  },
}))

vi.mock('../../../src/features/upgrade/package-detector', () => ({
  PackageDetector: class {
    streamOutdatedPackages = mocks.streamOutdatedPackages
    getOutdatedPackagesOnly = mocks.getOutdatedPackagesOnly
    hasPackageJson = mocks.hasPackageJson
    getCooldownDiagnostics = mocks.getCooldownDiagnostics
    installPlaces = 'the places of the scan'
    getUnreadableManifests = mocks.getUnreadableManifests
    getUnreadableFolders = mocks.getUnreadableFolders
    getSkippedDependencies = mocks.getSkippedDependencies
  },
}))

vi.mock('../../../src/features/debug', () => ({
  getPerformanceTracker: () => mocks.performanceTracker,
}))

vi.mock('../../../src/app/interactive-ui', () => ({
  InteractiveUI: class {
    constructor(_packageManager: unknown, options: unknown) {
      mocks.uiOptions.push(options)
    }
    selectPackagesToUpgradeProgressive = mocks.selectPackagesToUpgradeProgressive
    confirmUpgrade = mocks.confirmUpgrade
    insertResolvedPackages = mocks.insertResolvedPackages
    prefetchSecurityAudit = mocks.prefetchSecurityAudit
    setCooldownHeldCount = mocks.setCooldownHeldCount
    setCooldownUnsupported = mocks.setCooldownUnsupported
    getUnauditedCount = mocks.getUnauditedCount
    getDeclaredAudit = mocks.getDeclaredAudit
    stopSecurityAudit = mocks.stopSecurityAudit
  },
}))

vi.mock('../../../src/features/upgrade/upgrader', () => ({
  PackageUpgrader: class {
    constructor(...args: unknown[]) {
      mocks.upgraderCtor(...args)
    }
    upgradePackages = mocks.upgradePackages
  },
}))

vi.mock('../../../src/features/upgrade/verified-upgrade', () => ({
  VerifiedUpgrade: class {
    constructor(...args: unknown[]) {
      mocks.verifiedCtor(...args)
    }
    run = mocks.verifiedRun
  },
}))

vi.mock('../../../src/shared/package-manager', () => ({
  PackageManagerDetector: {
    resolve: mocks.detectPackageManager,
  },
}))

vi.mock('../../../src/shared/terminal', () => ({
  ConsoleUtils: {
    showProgress: vi.fn(),
    clearProgress: mocks.clearProgress,
  },
  TerminalInput: {
    holdKeys: mocks.holdKeys,
  },
}))

import { UpgradeRunner } from '../../../src/app/upgrade-runner'
import type { PackageLoadProgress, StreamOutdatedPackagesCallback } from '../../../src/shared/types'

/** The picker opens one turn after the scan has said `initial`. */
const pickerUp = () => new Promise((resolve) => setImmediate(resolve))

describe('UpgradeRunner terminal handoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    mocks.hasPackageJson.mockReturnValue(true)
    mocks.detectPackageManager.mockReturnValue({
      name: 'yarn',
      displayName: 'yarn',
      lockFile: 'yarn.lock',
      workspaceFile: null,
      installCommand: 'yarn install',
      color: null,
    })
    mocks.holdKeys.mockReturnValue(mocks.releaseKeys)
    mocks.getOutdatedPackagesOnly.mockImplementation((packages: any[]) => packages)
    mocks.insertResolvedPackages.mockImplementation(() => {})

    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      const progress = {
        phase: 'resolving',
        resolved: 0,
        total: 1,
        failed: 0,
        isLoading: true,
      }

      onEvent({ type: 'status', payload: { progress: { ...progress, phase: 'discovering' } } })

      onEvent({
        type: 'initial',
        payload: {
          allDependencies: [],
          uniquePackages: ['next'],
          currentVersions: new Map([['next', '^1.0.0']]),
          progress,
        },
      })

      onEvent({ type: 'status', payload: { progress } })
      onEvent({
        type: 'complete',
        payload: {
          packages: [
            {
              name: 'next',
              currentVersion: '^1.0.0',
              rangeVersion: '^1.1.0',
              latestVersion: '^2.0.0',
              type: 'dependencies',
              packageJsonPath: '/repo/package.json',
              isOutdated: true,
              hasRangeUpdate: true,
              hasMajorUpdate: true,
            },
          ],
          progress: {
            ...progress,
            resolved: 1,
            isLoading: false,
          },
        },
      })
    })
  })

  it.each([
    [{}, true],
    [{ audit: false }, false],
  ])('hands the audit choice %o to the picker', (options, audit) => {
    mocks.uiOptions.length = 0
    new UpgradeRunner({ cwd: '/repo', ...options })
    expect(mocks.uiOptions[0]).toMatchObject({ audit })
  })

  it('names cooldown-held packages instead of stopping at "up to date"', async () => {
    // A package whose every newer version is inside the window is not outdated,
    // so it never reaches the picker. Saying only "up to date" would hide it.
    const heldPackage = {
      name: 'axios',
      currentVersion: '^1.0.0',
      rangeVersion: '1.0.0',
      latestVersion: '1.0.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      heldByCooldown: {
        version: '1.1.0',
        publishedAt: '2024-06-01T00:00:00.000Z',
        ageMinutes: 12,
        count: 1,
      },
    }
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'complete',
        payload: {
          packages: [heldPackage],
          progress: { resolved: 1, total: 1, failed: 0, isLoading: false },
        },
      })
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('up to date'))
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('1 package(s) have a newer version held by the release-age cooldown')
    )
    // Fully-held packages are absent from the list, so the header carries the count.
    expect(mocks.setCooldownHeldCount).toHaveBeenCalledWith(1)
    logSpy.mockRestore()
  })

  it('counts a workspace-wide hold once in the header, not once per location', async () => {
    const held = {
      version: '1.1.0',
      publishedAt: '2024-06-01T00:00:00.000Z',
      ageMinutes: 12,
      count: 1,
    }
    const inWorkspace = (packageJsonPath: string) => ({
      name: 'axios',
      currentVersion: '^1.0.0',
      rangeVersion: '1.0.0',
      latestVersion: '1.0.0',
      type: 'dependencies',
      packageJsonPath,
      isOutdated: false,
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      heldByCooldown: held,
    })
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'complete',
        payload: {
          packages: [
            inWorkspace('/repo/package.json'),
            inWorkspace('/repo/apps/web/package.json'),
            inWorkspace('/repo/apps/api/package.json'),
          ],
          progress: { resolved: 1, total: 1, failed: 0, isLoading: false },
        },
      })
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.setCooldownHeldCount).toHaveBeenCalledWith(1)
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1 package(s) have a newer'))
    logSpy.mockRestore()
  })

  it('excludes partially-held packages from the header count (they have their own row)', async () => {
    const partiallyHeld = {
      name: 'axios',
      currentVersion: '^1.0.0',
      rangeVersion: '1.1.0',
      latestVersion: '1.1.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: true,
      hasRangeUpdate: true,
      hasMajorUpdate: false,
      heldByCooldown: {
        version: '2.0.0',
        publishedAt: '2024-06-01T00:00:00.000Z',
        ageMinutes: 12,
        count: 1,
      },
    }
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'package',
        payload: {
          packageName: 'axios',
          packageInfo: [partiallyHeld],
          progress: { resolved: 1, total: 1, failed: 0, isLoading: true },
        },
      })
    })
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.setCooldownHeldCount).toHaveBeenCalledWith(0)
    logSpy.mockRestore()
  })

  it('tells the picker when the cooldown could not act', async () => {
    // Fails open on missing publish times, so the picker must distinguish an inert
    // cooldown from a satisfied one.
    mocks.getCooldownDiagnostics.mockReturnValue({
      minimumReleaseAge: 10080,
      publishTimesAvailable: false,
    })
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.setCooldownUnsupported).toHaveBeenCalledWith(true)
    logSpy.mockRestore()
  })

  it('reports the cooldown as active when the registry supplies publish times', async () => {
    mocks.getCooldownDiagnostics.mockReturnValue({
      minimumReleaseAge: 10080,
      publishTimesAvailable: true,
    })
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.setCooldownUnsupported).toHaveBeenCalledWith(false)
    logSpy.mockRestore()
  })

  it('propagates the slowNetwork flag into the live progress object', async () => {
    let seenProgress: { slowNetwork?: boolean } | undefined
    const snapshotsAtPackage: (boolean | undefined)[] = []
    let scanDone!: () => void
    const scanned = new Promise<void>((resolve) => (scanDone = resolve))
    mocks.selectPackagesToUpgradeProgressive.mockImplementation(
      async (_states: unknown, progress: { slowNetwork?: boolean }) => {
        seenProgress = progress
        await scanned
        return []
      }
    )
    mocks.insertResolvedPackages.mockImplementation(() => {
      snapshotsAtPackage.push(seenProgress?.slowNetwork)
    })
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      // The detector awaits discovery I/O before any package arrives; the picker is up by then.
      await Promise.resolve()
      onEvent({
        type: 'initial',
        payload: {
          allDependencies: [],
          uniquePackages: ['next'],
          currentVersions: new Map(),
          progress: { resolved: 0, total: 1, failed: 0, isLoading: true },
        },
      })
      await pickerUp()
      onEvent({
        type: 'package',
        payload: {
          packageName: 'next',
          packageInfo: [],
          progress: {
            resolved: 1,
            total: 1,
            failed: 0,
            isLoading: true,
            slowNetwork: true,
          },
        },
      })
      onEvent({
        type: 'complete',
        payload: {
          packages: [],
          progress: {
            resolved: 1,
            total: 1,
            failed: 0,
            isLoading: false,
            slowNetwork: false,
          },
        },
      })
      scanDone()
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    logSpy.mockRestore()

    // The UI holds one live progress object; the hint must arrive through it.
    expect(snapshotsAtPackage).toEqual([true])
    expect(seenProgress?.slowNetwork).toBe(false) // and clear again on recovery
  })

  it('starts discovery, then mounts, refreshes scan status, and defers warnings until screen release', async () => {
    const order: string[] = []
    let liveProgress!: PackageLoadProgress
    let finish!: () => void
    let markMounted!: () => void
    const mounted = new Promise<void>((resolve) => {
      markMounted = resolve
    })
    const refresh = vi.fn(() => order.push(liveProgress.phase))
    mocks.selectPackagesToUpgradeProgressive.mockImplementation((_selection, progress, ready) => {
      liveProgress = progress
      order.push('mounted')
      expect(progress.phase).toBe('discovering')
      ready({ refresh, abort: vi.fn() })
      markMounted()
      return new Promise((resolve) => {
        finish = () => {
          order.push('released')
          ready(undefined)
          resolve([])
        }
      })
    })
    mocks.streamOutdatedPackages.mockImplementation(
      async (onEvent: StreamOutdatedPackagesCallback) => {
        order.push('scanning')
        await mounted
        onEvent({
          type: 'status',
          payload: { progress: { ...liveProgress, phase: 'collecting', packageJsonFiles: 2 } },
        })
        onEvent({ type: 'warning', payload: { message: 'Skipped directory' } })
        expect(order).toEqual(['scanning', 'mounted', 'collecting'])
        onEvent({
          type: 'complete',
          payload: { packages: [], progress: { ...liveProgress, phase: 'done', isLoading: false } },
        })
        finish()
      }
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {
      order.push('warning')
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await new UpgradeRunner({ cwd: '/repo' }).run()
      expect(order).toEqual(['scanning', 'mounted', 'collecting', 'done', 'released', 'warning'])
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Everything is up to date'))
    } finally {
      warn.mockRestore()
      log.mockRestore()
    }
  })

  describe('with a confirmation before the picker opens', () => {
    const streamedPackage = {
      name: 'next',
      currentVersion: '^1.0.0',
      rangeVersion: '^1.1.0',
      latestVersion: '^2.0.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: true,
      hasRangeUpdate: true,
      hasMajorUpdate: true,
    }

    /** A gate the test answers by hand, recording when it was asked. */
    const manualGate = (order: string[]) => {
      let answer!: (proceed: boolean) => void
      const confirmStart = vi.fn(() => {
        order.push('asked')
        return new Promise<boolean>((resolve) => {
          answer = resolve
        })
      })
      return { confirmStart, answer: (proceed: boolean) => answer(proceed) }
    }

    it('loads packages while it waits, then opens the picker with what has loaded', async () => {
      const order: string[] = []
      const gate = manualGate(order)
      let scanSignal!: AbortSignal
      mocks.streamOutdatedPackages.mockImplementation(
        async (onEvent: StreamOutdatedPackagesCallback, signal: AbortSignal) => {
          scanSignal = signal
          order.push('scanning')
          // The detector awaits I/O before its first package; the gate is asked by then.
          await Promise.resolve()
          onEvent({
            type: 'package',
            payload: {
              packageName: 'next',
              packageInfo: [streamedPackage] as any,
              progress: { phase: 'resolving', resolved: 1, total: 1, failed: 0, isLoading: true },
            },
          })
          onEvent({
            type: 'complete',
            payload: {
              packages: [streamedPackage] as any,
              progress: { phase: 'done', resolved: 1, total: 1, failed: 0, isLoading: false },
            },
          })
          order.push('loaded')
          gate.answer(true)
        }
      )
      let progressAtMount: PackageLoadProgress | undefined
      const refresh = vi.fn()
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(
        async (_selection, progress, ready) => {
          order.push('mounted')
          progressAtMount = { ...progress }
          ready({ refresh, abort: vi.fn() })
          return []
        }
      )
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await new UpgradeRunner({ cwd: '/repo' }).run(gate.confirmStart)

        expect(order).toEqual(['scanning', 'asked', 'loaded', 'mounted'])
        // Rows streamed in before the picker existed, with nothing to refresh yet.
        expect(mocks.insertResolvedPackages).toHaveBeenCalledTimes(1)
        expect(refresh).not.toHaveBeenCalled()
        expect(progressAtMount).toMatchObject({ phase: 'done', resolved: 1, isLoading: false })
        expect(scanSignal.aborted).toBe(true) // released once the run ends, as before
      } finally {
        log.mockRestore()
      }
    })

    it('aborts the scan and opens no picker when the answer is no', async () => {
      const order: string[] = []
      const gate = manualGate(order)
      let scanSignal!: AbortSignal
      mocks.streamOutdatedPackages.mockImplementation(
        (onEvent: StreamOutdatedPackagesCallback, signal: AbortSignal) => {
          scanSignal = signal
          onEvent({ type: 'warning', payload: { message: 'Skipped directory' } })
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          )
        }
      )
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
      try {
        const run = new UpgradeRunner({ cwd: '/repo' }).run(gate.confirmStart)
        await Promise.resolve()
        expect(scanSignal.aborted).toBe(false)
        gate.answer(false)
        await run
        await Promise.resolve()

        expect(scanSignal.aborted).toBe(true)
        expect(mocks.selectPackagesToUpgradeProgressive).not.toHaveBeenCalled()
        // The caller says why the run stopped; the runner adds nothing.
        expect(log).not.toHaveBeenCalled()
        expect(warn).not.toHaveBeenCalled()
        expect(error).not.toHaveBeenCalled()
        expect(exit).not.toHaveBeenCalled()
      } finally {
        log.mockRestore()
        warn.mockRestore()
        error.mockRestore()
        exit.mockRestore()
      }
    })

    it('reports a scan that failed while it waited without opening the picker', async () => {
      const order: string[] = []
      const gate = manualGate(order)
      mocks.streamOutdatedPackages.mockRejectedValue(new Error('discovery timed out'))
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
      try {
        const run = new UpgradeRunner({ cwd: '/repo' }).run(gate.confirmStart)
        await new Promise((resolve) => setImmediate(resolve))
        gate.answer(true)
        await run

        expect(mocks.selectPackagesToUpgradeProgressive).not.toHaveBeenCalled()
        expect(error).toHaveBeenCalledWith(expect.stringContaining('discovery timed out'))
        expect(exit).toHaveBeenCalledWith(2)
      } finally {
        error.mockRestore()
        exit.mockRestore()
      }
    })

    it('fails on a missing package.json before asking anything', async () => {
      mocks.hasPackageJson.mockReturnValue(false)
      const confirmStart = vi.fn(async () => true)
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
      try {
        await new UpgradeRunner({ cwd: '/no-pkg' }).run(confirmStart)

        expect(confirmStart).not.toHaveBeenCalled()
        expect(mocks.streamOutdatedPackages).not.toHaveBeenCalled()
        expect(exit).toHaveBeenCalledWith(2)
      } finally {
        error.mockRestore()
        exit.mockRestore()
      }
    })
  })

  describe('opening the picker', () => {
    type Emit = StreamOutdatedPackagesCallback
    const progress = { phase: 'resolving', resolved: 0, total: 1, failed: 0, isLoading: true }
    const initial = {
      type: 'initial',
      payload: { declaredVersions: [], currentVersions: new Map(), progress },
    } as any

    /** A scan that the test drives by hand. */
    const manualScan = () => {
      const scan = {} as { emit: Emit; end: () => void; fail: (error: Error) => void }
      mocks.streamOutdatedPackages.mockImplementation(
        (onEvent: Emit) =>
          new Promise<void>((resolve, reject) => {
            scan.emit = onEvent
            scan.end = resolve
            scan.fail = reject
          })
      )
      return scan
    }
    const opened = () => mocks.selectPackagesToUpgradeProgressive.mock.calls.length
    const tick = () => vi.advanceTimersByTimeAsync(0)
    /** Also what waits for the next turn; far less than the cap. */
    const settle = () => vi.advanceTimersByTimeAsync(1)

    beforeEach(() => {
      vi.useFakeTimers()
      mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])
      vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it('waits until the scan has the lookups out, holding the keys meanwhile', async () => {
      const scan = manualScan()
      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await tick()
      expect(mocks.holdKeys).toHaveBeenCalledTimes(1)
      expect(opened()).toBe(0)

      scan.emit(initial)
      await tick()
      expect(opened()).toBe(1)
      await run
      await settle()
      expect(vi.getTimerCount()).toBe(0)
      expect(mocks.releaseKeys).not.toHaveBeenCalled()
    })

    it('opens after 150 ms when the scan takes longer', async () => {
      manualScan()
      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await vi.advanceTimersByTimeAsync(149)
      expect(opened()).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(opened()).toBe(1)
      await run
      await settle()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('opens at once when the scan ends without saying that it started', async () => {
      const scan = manualScan()
      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await tick()
      scan.end()
      await tick()
      expect(opened()).toBe(1)
      await run
      await settle()
      expect(vi.getTimerCount()).toBe(0)
    })

    it('reports a scan that fails in that time at once, and gives the terminal back', async () => {
      const scan = manualScan()
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await tick()
      scan.fail(new Error('discovery timed out'))
      await run

      expect(opened()).toBe(0)
      expect(mocks.releaseKeys).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledWith(expect.stringContaining('discovery timed out'))
      expect(exit).toHaveBeenCalledWith(2)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('says that the screen is drawn one turn after it drew it', async () => {
      const scan = manualScan()
      const drawn = vi.fn()
      let toldInTheSameTurn: number | undefined
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(() => {
        queueMicrotask(() => {
          toldInTheSameTurn = drawn.mock.calls.length
        })
        return new Promise(() => {})
      })
      void new UpgradeRunner({ cwd: '/repo' }).run(undefined, drawn)
      await tick()
      expect(drawn).not.toHaveBeenCalled()
      scan.emit(initial)
      await settle()
      await settle()
      expect(toldInTheSameTurn).toBe(0)
      expect(drawn).toHaveBeenCalledTimes(1)
    })
  })

  it('releases the session before reporting a scan failure', async () => {
    const order: string[] = []
    let rejectUI!: (error: unknown) => void
    const abort = vi.fn((error) => {
      order.push('released')
      rejectUI(error)
    })
    mocks.selectPackagesToUpgradeProgressive.mockImplementation((_selection, _progress, ready) => {
      ready({ refresh: vi.fn(), abort })
      return new Promise((_resolve, reject) => {
        rejectUI = reject
      })
    })
    const error = new Error('scan failed')
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'initial',
        payload: { declaredVersions: [], currentVersions: new Map(), progress: {} },
      })
      await pickerUp()
      throw error
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {
      order.push('error')
    })
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    try {
      await new UpgradeRunner({ cwd: '/repo' }).run()
      expect(abort).toHaveBeenCalledWith(error)
      expect(order).toEqual(['released', 'error'])
      expect(exit).toHaveBeenCalledWith(2)
    } finally {
      log.mockRestore()
      exit.mockRestore()
    }
  })

  it('cancels background discovery on early quit without claiming everything is current', async () => {
    let signal!: AbortSignal
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])
    mocks.streamOutdatedPackages.mockImplementation(
      (_onEvent: unknown, scanSignal: AbortSignal) => {
        signal = scanSignal
        return new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        )
      }
    )
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await new UpgradeRunner({ cwd: '/repo' }).run()
      await Promise.resolve()
      expect(signal.aborted).toBe(true)
      expect(mocks.stopSecurityAudit).toHaveBeenCalled()
      expect(log).toHaveBeenCalledWith(expect.stringContaining('Nothing selected'))
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Everything is up to date'))
      expect(error).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  })

  it('reports a stream failure that arrives while confirmation is open', async () => {
    const emitDefaultEvents = mocks.streamOutdatedPackages.getMockImplementation()!
    let failScan!: (error: unknown) => void
    mocks.streamOutdatedPackages.mockImplementation(
      async (onEvent: StreamOutdatedPackagesCallback) => {
        await emitDefaultEvents(onEvent)
        await new Promise((_resolve, reject) => {
          failScan = reject
        })
      }
    )
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      {
        name: 'next',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^1.1.0',
        currentVersionSpecifier: '^1.0.0',
      },
    ])
    mocks.confirmUpgrade.mockImplementation(async () => {
      failScan(new Error('late stream failure'))
      await new Promise((resolve) => setImmediate(resolve))
      return true
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    try {
      await new UpgradeRunner({ cwd: '/repo' }).run()
      expect(error).toHaveBeenCalledWith(expect.stringContaining('late stream failure'))
      expect(mocks.upgradePackages).not.toHaveBeenCalled()
    } finally {
      error.mockRestore()
      log.mockRestore()
      exit.mockRestore()
    }
  })

  it('exits early with up-to-date message when no outdated packages', async () => {
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'initial',
        payload: {
          allDependencies: [],
          uniquePackages: [],
          currentVersions: new Map(),
          progress: { resolved: 0, total: 0, failed: 0, isLoading: true },
        },
      })
      onEvent({
        type: 'complete',
        payload: {
          packages: [],
          progress: { resolved: 0, total: 0, failed: 0, isLoading: false },
        },
      })
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('up to date'))
    expect(mocks.upgradePackages).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('still says "up to date" beside a peer range that was left as written', async () => {
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'complete',
        payload: {
          packages: [],
          progress: { resolved: 0, total: 0, failed: 0, isLoading: false },
        },
      })
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])
    mocks.getSkippedDependencies.mockReturnValueOnce([
      { name: 'react', current: '^17 || ^18', type: 'peerDependencies', reason: 'r' },
    ] as any)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('up to date'))
    logSpy.mockRestore()
  })

  it('says how many packages could not be checked instead of "up to date"', async () => {
    // A failed registry lookup is not an up-to-date package: nothing is known about it.
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      onEvent({
        type: 'complete',
        payload: {
          packages: [],
          progress: { resolved: 3, total: 3, failed: 2, isLoading: false },
        },
      })
    })
    mocks.getOutdatedPackagesOnly.mockReturnValue([])
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('up to date'))
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('2 package(s) could not be checked')
    )
    logSpy.mockRestore()
  })

  describe('with only held packages left', () => {
    const hold = {
      version: '1.0.1',
      publishedAt: '2026-07-26T14:51:07.269Z',
      ageMinutes: 60,
      eligibleInMinutes: 60,
    }
    const heldPackage = {
      name: 'vuln',
      currentVersion: '^1.0.0',
      isOutdated: false,
      heldByCooldown: { ...hold, count: 1 },
    }
    const heldFix = { ...hold, clears: 1, takeEarly: 'add "vuln@1.0.1" to the list' }

    /** The lines printed after the picker closed over one held package, audited to `vulnerability`. */
    const summary = async (
      vulnerability: Record<string, unknown> | undefined,
      { failed = 0, cooldown = true, row = {}, packages = [heldPackage] as any[] } = {}
    ) => {
      mocks.getCooldownDiagnostics.mockReturnValue(
        cooldown
          ? ({ minimumReleaseAge: 120, source: '.npmrc', publishTimesAvailable: true } as never)
          : null
      )
      mocks.insertResolvedPackages.mockImplementation((selection: any) => {
        selection.insert([
          {
            name: 'vuln',
            currentVersionSpecifier: '^1.0.0',
            type: 'dependencies',
            vulnerability,
            ...row,
          },
          { name: 'other', currentVersionSpecifier: '^1.0.0', type: 'dependencies' },
        ])
      })
      mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
        const progress = { resolved: 1, total: 1, failed, isLoading: false }
        const packageInfo = packages
        onEvent({ type: 'package', payload: { packageName: 'vuln', packageInfo, progress } })
        onEvent({ type: 'complete', payload: { packages, progress } })
      })
      mocks.getOutdatedPackagesOnly.mockReturnValue([])
      mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await new UpgradeRunner({ cwd: '/repo' }).run()
      const printed = logSpy.mock.calls.map(([line]) => String(line)).join('\n')
      logSpy.mockRestore()
      mocks.getCooldownDiagnostics.mockReturnValue(null)
      return printed
    }
    const vulnerable = { count: 1, highestSeverity: 'critical', heldFix }

    it('names the held fix instead of "up to date"', async () => {
      const printed = await summary(vulnerable)
      expect(printed).not.toContain('up to date')
      expect(printed).toContain('whose fix the release-age cooldown (2h, from .npmrc) holds back:')
      expect(printed).toContain('To take it now, add "vuln@1.0.1" to the list.')
    })

    it('names it below the failed lookups too', async () => {
      const printed = await summary(vulnerable, { failed: 2 })
      expect(printed).toMatch(/2 package\(s\) could not be checked.*known vulnerability/s)
    })

    it('names a fresh vulnerable version that nothing fixes', async () => {
      const printed = await summary(
        { count: 1, highestSeverity: 'critical' },
        { row: { installedInCooldown: hold } }
      )
      expect(printed).not.toContain('up to date')
      expect(printed).toContain('no upgrade on offer fixes, in a version that is itself inside')
      // Once, not in the list of the others as well.
      expect(printed.split('  vuln  ^1.0.0  [vuln: 1 critical]  published 1h ago')).toHaveLength(2)
      expect(printed.match(/no upgrade on offer fixes/g)).toHaveLength(1)
    })

    it.each([[[heldPackage]], [[]]])('says so when the audit failed, over %j', async (packages) => {
      mocks.getUnauditedCount.mockReturnValueOnce(1)
      const expected =
        '1 package(s) could not be checked for known vulnerabilities — the audit failed.'
      expect(await summary(undefined, { packages })).toContain(expected)
      expect(await summary(undefined, { packages })).not.toContain('vulnerabilities')
    })

    it('names a vulnerability that no version fixes instead of "up to date"', async () => {
      const printed = await summary({ count: 1, highestSeverity: 'critical' })
      expect(printed).not.toContain('up to date')
      expect(printed).toContain('No updates found.')
      expect(printed).toContain(
        '1 package(s) have a known vulnerability that no upgrade on offer fixes:\n  vuln  ^1.0.0  [vuln: 1 critical]'
      )
      expect(printed).toContain('1 package(s) have a newer version held')
      // Nothing is held back without a cooldown, so there is no list to take it early with.
      expect(await summary(vulnerable, { cooldown: false })).toContain('no upgrade on offer fixes:')
    })
  })

  describe('with nothing to pick, so that the picker closed by itself', () => {
    const declared = (name: string, more = {}) => ({
      name,
      currentVersion: '^1.0.0',
      isOutdated: false,
      ...more,
    })
    const found = (count: number, highestSeverity: string | null) => ({
      vulnerabilities: Array.from({ length: count }, (_, id) => ({ id })),
      highestSeverity,
    })
    const summary = async (packages: object[], audit: unknown, failed = 0) => {
      mocks.getDeclaredAudit.mockResolvedValueOnce(audit)
      mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
        const progress = { resolved: 1, total: 1, failed, isLoading: false }
        onEvent({ type: 'complete', payload: { packages, progress } })
      })
      mocks.getOutdatedPackagesOnly.mockReturnValue([])
      mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      await new UpgradeRunner({ cwd: '/repo' }).run()
      const printed = logSpy.mock.calls.map(([line]) => String(line)).join('\n')
      logSpy.mockRestore()
      return printed
    }

    it('names the known vulnerabilities, once for each range', async () => {
      const packages = [declared('request'), declared('request'), declared('ip'), declared('zod')]
      const advisories = new Map([
        ['request@^1.0.0', found(2, 'high')],
        ['ip@^1.0.0', found(1, 'low')],
        ['zod@^1.0.0', found(0, null)],
      ])
      const printed = await summary(packages, { advisories, failed: new Set() })
      expect(printed).not.toContain('up to date')
      expect(printed).toContain(
        '2 package(s) have a known vulnerability that no upgrade on offer fixes:\n  request  ^1.0.0  [vuln: 2 high]\n  ip  ^1.0.0  [vuln: 1 low]'
      )
      expect(await summary(packages, { advisories, failed: new Set() }, 1)).toMatch(
        /1 package\(s\) could not be checked.*known vulnerability/s
      )
    })

    it('says nothing of a package of the repo that npm has under the same name', async () => {
      const advisories = new Map([['mine@^1.0.0', found(1, 'high')]])
      const own = [declared('mine', { unpublished: true })]
      const printed = await summary(own, { advisories, failed: new Set(['mine@^1.0.0']) })
      expect(printed).toContain('up to date')
      expect(printed).not.toContain('vulnerabilit')
    })

    it('says when they were not checked', async () => {
      const failed = new Set(['request@^1.0.0', 'ip@^1.0.0'])
      const packages = [declared('request'), declared('request'), declared('ip'), declared('zod')]
      expect(await summary(packages, { advisories: new Map(), failed })).toContain(
        '2 package(s) could not be checked for known vulnerabilities — the audit failed.'
      )
      // With --no-audit nobody asked for it.
      expect(await summary(packages, null)).not.toContain('vulnerabilities')
    })
  })

  it('exits with "No packages selected" when selection returns empty', async () => {
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([])

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Nothing selected'))
    expect(mocks.upgradePackages).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('exits with "Upgrade cancelled" when user declines confirmation', async () => {
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      {
        name: 'next',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^1.1.0',
        currentVersionSpecifier: '^1.0.0',
      },
    ])
    mocks.confirmUpgrade.mockResolvedValue(false)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Upgrade cancelled'))
    expect(mocks.upgradePackages).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it('calls upgradePackages when user confirms', async () => {
    const choice = {
      name: 'next',
      packageJsonPath: '/repo/package.json',
      dependencyType: 'dependencies',
      upgradeType: 'range',
      targetVersion: '^1.1.0',
      currentVersionSpecifier: '^1.0.0',
    }
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([choice])
    mocks.confirmUpgrade.mockResolvedValue(true)
    mocks.upgradePackages.mockResolvedValue(undefined)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    expect(mocks.upgradePackages).toHaveBeenCalledTimes(1)
    expect(mocks.verifiedRun).not.toHaveBeenCalled()
    logSpy.mockRestore()
  })

  it.each([
    ['in the scanned directory', { cwd: '/repo' }, '/repo'],
    ['in the current directory by default', {}, process.cwd()],
  ])('runs the verify command on what the user picked, %s', async (_label, options, cwd) => {
    const choice = {
      name: 'next',
      packageJsonPath: '/repo/package.json',
      dependencyType: 'dependencies',
      upgradeType: 'range',
      targetVersion: '^1.1.0',
      currentVersionSpecifier: '^1.0.0',
    }
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([choice])
    mocks.confirmUpgrade.mockResolvedValue(true)
    mocks.verifiedRun.mockResolvedValue({ kept: ['next'], reverted: [] })

    await new UpgradeRunner({ ...options, verify: 'npm test' }).run()

    expect(mocks.upgradePackages).not.toHaveBeenCalled()
    expect(mocks.verifiedCtor.mock.calls[0][1]).toEqual({ command: 'npm test', cwd })
    expect(mocks.verifiedRun).toHaveBeenCalledWith([choice])
  })

  it('tells the upgrader where it is started, and where the scan has the projects installed', () => {
    new UpgradeRunner({ cwd: '/repo/templates/a' })
    const [, options] = mocks.upgraderCtor.mock.calls[0]
    expect(options).toEqual({ cwd: '/repo/templates/a', places: 'the places of the scan' })
  })

  it('exits 2 (error) when no package.json is found', async () => {
    mocks.hasPackageJson.mockReturnValue(false)
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await new UpgradeRunner({ cwd: '/no-pkg' }).run()

    expect(exitSpy).toHaveBeenCalledWith(2)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No package.json'))
    exitSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('resolves the package manager from its options (override or detection)', () => {
    new UpgradeRunner({ cwd: '/repo', packageManager: 'pnpm' })
    expect(mocks.detectPackageManager).toHaveBeenCalledWith({
      cwd: '/repo',
      packageManager: 'pnpm',
    })
  })

  it('appends each streamed package to the selection UI and refreshes it', async () => {
    const streamedPackage = {
      name: 'next',
      currentVersion: '^1.0.0',
      rangeVersion: '^1.1.0',
      latestVersion: '^2.0.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: true,
      hasRangeUpdate: true,
      hasMajorUpdate: true,
    }
    // The detector's final list is authoritative once loading completes.
    const completed = [streamedPackage, { ...streamedPackage, name: 'zod' }]
    const declaredVersions = [
      { name: 'next', version: '^1.0.0' },
      { name: 'zod', version: '^1.0.0' },
    ]
    let scanDone!: () => void
    const scanned = new Promise<void>((resolve) => (scanDone = resolve))
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      // The detector awaits discovery I/O before any package arrives; the picker is up by then.
      await Promise.resolve()
      const progress = { resolved: 0, total: 2, failed: 0, isLoading: true }
      onEvent({
        type: 'initial',
        payload: {
          allDependencies: [],
          uniquePackages: ['next', 'zod'],
          currentVersions: new Map([['next', '^1.0.0']]),
          declaredVersions,
          progress,
        },
      })
      await pickerUp()
      onEvent({
        type: 'package',
        payload: {
          packageName: 'next',
          packageInfo: [streamedPackage],
          progress: { ...progress, resolved: 1 },
        },
      })
      onEvent({
        type: 'package',
        payload: {
          packageName: 'zod',
          packageInfo: [{ ...streamedPackage, name: 'zod' }],
          progress: { ...progress, resolved: 2 },
        },
      })
      onEvent({
        type: 'complete',
        payload: {
          packages: completed,
          progress: { ...progress, resolved: 2, isLoading: false },
        },
      })
      scanDone()
    })
    const refresh = vi.fn()
    mocks.selectPackagesToUpgradeProgressive.mockImplementation(
      async (_states: any, _progress: any, onReady: (refresh: () => void) => void) => {
        onReady({ refresh, abort: vi.fn() } as any)
        await scanned
        return []
      }
    )

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.insertResolvedPackages).toHaveBeenCalledTimes(2)
    // The audit of every declared version starts before the first row is inserted.
    expect(mocks.prefetchSecurityAudit).toHaveBeenCalledExactlyOnceWith(declaredVersions)
    expect(mocks.prefetchSecurityAudit.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.insertResolvedPackages.mock.invocationCallOrder[0]
    )
    expect(mocks.insertResolvedPackages.mock.calls[1][1]).toEqual([
      { ...streamedPackage, name: 'zod' },
    ])
    // Once for completion; the picker opens after the initial event and draws what that said. Each
    // package refreshes twice: for the rows it reveals and for the progress line, one frame.
    expect(refresh).toHaveBeenCalledTimes(5)
    expect(mocks.getOutdatedPackagesOnly).toHaveBeenCalledWith(completed)
    logSpy.mockRestore()
  })

  it('re-enters progressive selection when declining confirmation while still loading', async () => {
    const streamedPackage = {
      name: 'next',
      currentVersion: '^1.0.0',
      rangeVersion: '^1.1.0',
      latestVersion: '^2.0.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: true,
      hasRangeUpdate: true,
      hasMajorUpdate: true,
    }
    // The stream delivers one package but never completes: progress stays loading.
    mocks.streamOutdatedPackages.mockImplementation(async (onEvent: any) => {
      const progress = { resolved: 0, total: 1, failed: 0, isLoading: true }
      onEvent({
        type: 'initial',
        payload: {
          allDependencies: [],
          uniquePackages: ['next'],
          currentVersions: new Map([['next', '^1.0.0']]),
          progress,
        },
      })
      onEvent({
        type: 'package',
        payload: {
          packageName: 'next',
          packageInfo: [streamedPackage],
          progress: { ...progress, resolved: 1 },
        },
      })
    })
    mocks.selectPackagesToUpgradeProgressive
      .mockImplementationOnce(async (_states: any, _progress: any, onReady: any) => {
        onReady({ refresh: vi.fn(), abort: vi.fn() })
        return [
          {
            name: 'next',
            packageJsonPath: '/repo/package.json',
            dependencyType: 'dependencies',
            upgradeType: 'range',
            targetVersion: '^1.1.0',
            currentVersionSpecifier: '^1.0.0',
          },
        ]
      })
      .mockImplementationOnce(async (_states: any, _progress: any, onReady: any) => {
        onReady({ refresh: vi.fn(), abort: vi.fn() })
        return []
      })
    mocks.confirmUpgrade.mockResolvedValueOnce(null)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.selectPackagesToUpgradeProgressive).toHaveBeenCalledTimes(2)
    // The same list and progress, so that nothing chosen, counted or remembered is lost.
    const [first, second] = mocks.selectPackagesToUpgradeProgressive.mock.calls
    expect(second[0]).toBe(first[0])
    expect(second[1]).toBe(first[1])
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Nothing selected'))
    logSpy.mockRestore()
  })

  it('rejects selections that no longer match a known package', async () => {
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      {
        name: 'ghost',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '',
        currentVersionSpecifier: '^1.0.0',
      },
    ])
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as any)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await new UpgradeRunner({ cwd: '/repo' }).run()

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Invalid selections detected'))
      expect(exitSpy).toHaveBeenCalledWith(2)
    } finally {
      exitSpy.mockRestore()
      errorSpy.mockRestore()
      logSpy.mockRestore()
    }
  })

  it('counts an upgrade as major when it is breaking, not when its range is left behind', async () => {
    const choice = (from: string, to: string, upgradeType = 'latest') => ({
      name: 'next',
      packageJsonPath: '/repo/package.json',
      dependencyType: 'dependencies',
      upgradeType,
      targetVersion: to,
      currentVersionSpecifier: from,
    })
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      choice('~1.2.0', '~1.9.0'),
      choice('0.2.0', '0.3.0'),
      choice('^1.0.0', '^1.1.0', 'range'),
    ])
    mocks.confirmUpgrade.mockResolvedValue(true)
    mocks.upgradePackages.mockResolvedValue(undefined)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    const logged = logSpy.mock.calls.flat().join('\n')
    logSpy.mockRestore()

    expect(logged).toContain('2 minor/patch upgrade(s)')
    expect(logged).toContain('1 major upgrade(s)')
  })

  describe('says before the question', () => {
    const choice = (packageJsonPath: string, catalog?: string) => ({
      ...{ name: 'next', packageJsonPath, dependencyType: 'dependencies', upgradeType: 'range' },
      ...{ targetVersion: '^1.1.0', currentVersionSpecifier: '^1.0.0', catalog },
    })
    const summaryOf = async (choices: unknown[], options = {}) => {
      mocks.selectPackagesToUpgradeProgressive.mockResolvedValue(choices)
      mocks.confirmUpgrade.mockResolvedValue(false)
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      await new UpgradeRunner({ cwd: '/repo', ...options }).run()
      const printed = stripVTControlCharacters(log.mock.calls.join('\n'))
      log.mockRestore()
      return printed.split('\n').filter((line) => /modified/.test(line))
    }

    beforeEach(() => {
      const emit = mocks.streamOutdatedPackages.getMockImplementation()!
      mocks.streamOutdatedPackages.mockImplementation((onEvent: StreamOutdatedPackagesCallback) =>
        emit((event: Parameters<StreamOutdatedPackagesCallback>[0]) => {
          if (event.type === 'complete') {
            const [one] = event.payload.packages
            const paths = [
              '/repo/package.json',
              '/repo/a/package.json',
              '/repo/pnpm-workspace.yaml',
            ]
            event.payload.packages = paths.map((packageJsonPath) => ({ ...one, packageJsonPath }))
          }
          onEvent(event)
        })
      )
    })

    it('which files change, by their names', async () => {
      const [root, member] = [choice('/repo/package.json'), choice('/repo/a/package.json')]
      const catalog = choice('/repo/pnpm-workspace.yaml', 'default')
      expect(await summaryOf([root, member])).toEqual(['2 package.json file(s) will be modified'])
      expect(await summaryOf([catalog])).toEqual(['1 pnpm-workspace.yaml file(s) will be modified'])
      expect(await summaryOf([root, catalog])).toEqual([
        '1 package.json file(s) will be modified',
        '1 pnpm-workspace.yaml file(s) will be modified',
      ])
    })

    it('that -g changes none, and the exact version it installs', async () => {
      mocks.uiOptions.length = 0
      expect(await summaryOf([choice('/repo/package.json')], { global: true })).toEqual([
        'They are installed globally, no file of a project is modified',
      ])
      expect(mocks.uiOptions[0]).toMatchObject({ saveExact: true })
    })
  })

  it('says how many packages the list did not have yet when Enter was pressed', async () => {
    const info = (name: string) => ({
      ...{ name, currentVersion: '^1.0.0', rangeVersion: '1.1.0', latestVersion: '2.0.0' },
      ...{ type: 'dependencies', packageJsonPath: '/repo/package.json' },
      ...{ isOutdated: true, hasRangeUpdate: true, hasMajorUpdate: true },
    })
    let onEvent!: StreamOutdatedPackagesCallback
    const progress = { phase: 'resolving', resolved: 0, total: 4, failed: 0, isLoading: true }
    const names = ['a', 'b', 'c', 'd']
    mocks.streamOutdatedPackages.mockImplementation(async (listener) => {
      onEvent = listener
      const currentVersions = new Map(names.map((name) => [name, '^1.0.0']))
      onEvent({ type: 'initial', payload: { currentVersions, progress } } as never)
      // `d` has been looked up, but the list holds it back for the ones above it.
      for (const [index, name] of ['a', 'd'].entries()) {
        const payload = {
          packageName: name,
          packageInfo: [info(name)],
          progress: { ...progress, resolved: index + 1 },
        }
        onEvent({ type: 'package', payload } as never)
      }
    })
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      {
        ...{ name: 'a', packageJsonPath: '/repo/package.json', dependencyType: 'dependencies' },
        ...{ upgradeType: 'range', targetVersion: '^1.1.0', currentVersionSpecifier: '^1.0.0' },
      },
    ])
    mocks.confirmUpgrade
      .mockImplementationOnce(async () => {
        const done = { ...progress, phase: 'done', resolved: 4, isLoading: false }
        onEvent({
          type: 'complete',
          payload: { packages: names.map(info), progress: done },
        } as never)
        return null
      })
      .mockResolvedValueOnce(false)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()
    log.mockRestore()

    expect(mocks.confirmUpgrade.mock.calls.map((call) => call[1])).toEqual([
      { count: 3, total: 4 },
      undefined,
    ])
  })

  it('summarizes major-only upgrades in the confirmation banner', async () => {
    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue([
      {
        name: 'next',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies',
        upgradeType: 'latest',
        targetVersion: '^2.0.0',
        currentVersionSpecifier: '^1.0.0',
      },
    ])
    mocks.confirmUpgrade.mockResolvedValue(true)
    mocks.upgradePackages.mockResolvedValue(undefined)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    await new UpgradeRunner({ cwd: '/repo' }).run()

    const logged = logSpy.mock.calls.flat().join('\n')
    expect(logged).toContain('1 major upgrade(s)')
    expect(logged).not.toContain('minor/patch upgrade(s)')
    expect(mocks.upgradePackages).toHaveBeenCalledTimes(1)
    logSpy.mockRestore()
  })

  it('does not print a standalone banner when returning from confirmation to selection', async () => {
    const selectedChoices = [
      {
        name: 'next',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^1.1.0',
        currentVersionSpecifier: '^1.0.0',
      },
    ]

    mocks.selectPackagesToUpgradeProgressive.mockResolvedValue(selectedChoices)
    mocks.confirmUpgrade.mockResolvedValueOnce(null).mockResolvedValueOnce(false)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const clearSpy = vi.spyOn(console, 'clear').mockImplementation(() => {})

    await new UpgradeRunner({ cwd: '/repo' }).run()

    expect(mocks.clearProgress).toHaveBeenCalledTimes(1)
    const calls = mocks.selectPackagesToUpgradeProgressive.mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[1].slice(0, 2)).toEqual(calls[0].slice(0, 2))
    expect(calls[1][0]).toBe(calls[0][0])
    expect(clearSpy).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('inup'))
    expect(mocks.upgradePackages).not.toHaveBeenCalled()
  })

  describe('revealing the list from the top', () => {
    const outdated = (name: string) => ({
      name,
      currentVersion: '^1.0.0',
      rangeVersion: '^1.1.0',
      latestVersion: '^2.0.0',
      type: 'dependencies',
      packageJsonPath: '/repo/package.json',
      isOutdated: true,
      hasRangeUpdate: true,
      hasMajorUpdate: true,
    })
    const loading = {
      phase: 'resolving',
      resolved: 0,
      total: 3,
      failed: 0,
      isLoading: true,
    } as const
    const initial = (...names: string[]) => ({
      type: 'initial' as const,
      payload: {
        currentVersions: new Map(names.map((name) => [name, '^1.0.0'])),
        declaredVersions: names.map((name) => ({ name, version: '^1.0.0' })),
        progress: loading,
      },
    })
    const arrived = (name: string) => ({
      type: 'package' as const,
      payload: { packageName: name, packageInfo: [outdated(name)] as any, progress: loading },
    })
    const complete = (...names: string[]) => ({
      type: 'complete' as const,
      payload: {
        packages: names.map(outdated) as any,
        progress: { ...loading, phase: 'done', isLoading: false } as const,
      },
    })
    /** Names of the rows handed to the list, one entry per insert. */
    const inserted = () =>
      mocks.insertResolvedPackages.mock.calls.map((call) =>
        (call[1] as Array<{ name: string }>).map((pkg) => pkg.name)
      )

    let log: ReturnType<typeof vi.spyOn>
    beforeEach(() => {
      log = vi.spyOn(console, 'log').mockImplementation(() => {})
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(async (_s, _p, ready) => {
        ready({ refresh: vi.fn(), abort: vi.fn() })
        return []
      })
    })
    afterEach(() => {
      log.mockRestore()
      vi.useRealTimers()
    })

    it('shows a package that resolved early once the packages listed above it have loaded', async () => {
      mocks.streamOutdatedPackages.mockImplementation(
        async (onEvent: StreamOutdatedPackagesCallback) => {
          await Promise.resolve()
          onEvent(initial('zod', 'next', 'axios'))
          onEvent(arrived('zod'))
          onEvent(arrived('axios'))
          onEvent(arrived('next'))
          onEvent(complete('axios', 'next', 'zod'))
        }
      )

      await new UpgradeRunner({ cwd: '/repo' }).run()

      expect(inserted()).toEqual([['axios'], ['next', 'zod']])
    })

    it('shows a held package after a short wait while one above it is still loading', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      let finishScan!: () => void
      const scanFinished = new Promise<void>((resolve) => {
        finishScan = resolve
      })
      mocks.streamOutdatedPackages.mockImplementation(
        async (onEvent: StreamOutdatedPackagesCallback) => {
          await Promise.resolve()
          onEvent(initial('axios', 'zod'))
          onEvent(arrived('zod'))
          await scanFinished
          onEvent(complete('zod'))
        }
      )
      const refresh = vi.fn()
      let closePicker!: () => void
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(async (_s, _p, ready) => {
        ready({ refresh, abort: vi.fn() })
        await new Promise<void>((resolve) => {
          closePicker = resolve
        })
        return []
      })

      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await vi.advanceTimersByTimeAsync(299)
      expect(inserted()).toEqual([])
      refresh.mockClear()

      await vi.advanceTimersByTimeAsync(1)
      expect(inserted()).toEqual([['zod']])
      expect(refresh).toHaveBeenCalled()

      finishScan()
      await vi.advanceTimersByTimeAsync(0)
      closePicker()
      await run
      expect(inserted()).toEqual([['zod']])
    })

    it('shows every held package before it reports that loading finished', async () => {
      let progress!: PackageLoadProgress
      const loadingAtInsert: boolean[] = []
      mocks.insertResolvedPackages.mockImplementation(() => {
        loadingAtInsert.push(progress.isLoading)
      })
      let scanDone!: () => void
      const scanned = new Promise<void>((resolve) => (scanDone = resolve))
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(async (_s, live, ready) => {
        progress = live
        ready({ refresh: vi.fn(), abort: vi.fn() })
        await scanned
        return []
      })
      mocks.streamOutdatedPackages.mockImplementation(
        async (onEvent: StreamOutdatedPackagesCallback) => {
          await Promise.resolve()
          onEvent(initial('axios', 'zod'))
          await pickerUp()
          onEvent(arrived('zod'))
          // axios never arrives: the scan's end still shows zod.
          onEvent(complete('zod'))
          scanDone()
        }
      )

      await new UpgradeRunner({ cwd: '/repo' }).run()

      expect(inserted()).toEqual([['zod']])
      expect(loadingAtInsert).toEqual([true])
    })

    it('drops the rows it still holds when the run ends', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      let closePicker!: () => void
      mocks.selectPackagesToUpgradeProgressive.mockImplementation(async (_s, _p, ready) => {
        ready({ refresh: vi.fn(), abort: vi.fn() })
        await new Promise<void>((resolve) => {
          closePicker = resolve
        })
        return []
      })
      mocks.streamOutdatedPackages.mockImplementation(
        async (onEvent: StreamOutdatedPackagesCallback) => {
          await Promise.resolve()
          onEvent(initial('axios', 'zod'))
          onEvent(arrived('zod'))
          await new Promise(() => {}) // still loading when the user quits
        }
      )

      const run = new UpgradeRunner({ cwd: '/repo' }).run()
      await vi.advanceTimersByTimeAsync(0) // the scan says `initial`
      await pickerUp()
      closePicker()
      await run
      await vi.advanceTimersByTimeAsync(1000)

      expect(inserted()).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })
  })
})

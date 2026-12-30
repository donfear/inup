import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { InteractiveUI } from '../../../src/app/interactive-ui'
import { runInteractiveSession, SelectionList } from '../../../src/features/interactive'
import { TerminalInput } from '../../../src/shared/terminal'
import type { PackageManagerInfo } from '../../../src/shared/types'
import { makePackageInfo } from '../../fixtures/package-info-factory'
import { makeSelectionState } from '../../fixtures/selection-state-factory'
import { type FakeStdin, installFakeStdin } from '../../helpers/fake-stdin'
import { captureStdout, type TerminalCapture } from '../../helpers/terminal-capture'

// Replace only the interactive session — the state builders and controllers
// under the same barrel stay real.
vi.mock('../../../src/features/interactive', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/features/interactive')>()
  return {
    ...original,
    runInteractiveSession: vi.fn(),
  }
})

const sessionMock = vi.mocked(runInteractiveSession)

const npmInfo: PackageManagerInfo = {
  name: 'npm',
  displayName: 'npm',
  lockFile: 'package-lock.json',
  workspaceFile: null,
  installCommand: 'npm install',
}

beforeEach(() => {
  sessionMock.mockReset()
})

/** Opens the picker on one package, with everything loaded. */
function openOnOnePackage(ui: InteractiveUI) {
  const selection = new SelectionList(ui.createSelectionStates([makePackageInfo()]))
  const progress = { phase: 'done', resolved: 1, total: 1, failed: 0, isLoading: false } as const
  return ui.selectPackagesToUpgradeProgressive(selection, progress, () => {})
}

describe('InteractiveUI.selectPackagesToUpgradeProgressive with everything loaded', () => {
  it('maps the session result through createUpgradeChoices with prefix preservation', async () => {
    const ui = new InteractiveUI(npmInfo)
    sessionMock.mockImplementation(async (selection: SelectionList) => {
      selection.items[0].selectedOption = 'latest'
      return selection.items
    })

    const choices = await openOnOnePackage(ui)

    expect(choices).toHaveLength(1)
    expect(choices[0]).toMatchObject({
      name: 'test-pkg',
      targetVersion: '^2.0.0',
      upgradeType: 'latest',
    })
  })

  it('writes bare versions when saveExact is enabled', async () => {
    const ui = new InteractiveUI(npmInfo, { saveExact: true })
    sessionMock.mockImplementation(async (selection: SelectionList) => {
      selection.items[0].selectedOption = 'latest'
      return selection.items
    })

    const choices = await openOnOnePackage(ui)

    expect(choices[0].targetVersion).toBe('2.0.0')
  })

  it.each([
    [{}, undefined],
    [{ audit: false }, true],
  ])('with %o hands the session an audit that is off: %s', async (options, off) => {
    const ui = new InteractiveUI(npmInfo, options)
    sessionMock.mockResolvedValue([])

    await openOnOnePackage(ui)

    const controller = sessionMock.mock.calls[0][4]
    expect(controller.getProgress().off).toBe(off)
  })

  it('counts the rows whose audit failed', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')))
    const ui = new InteractiveUI(npmInfo)
    expect(ui.getUnauditedCount()).toBe(0)

    ui.enqueueSecurityAudit([makeSelectionState()])
    await vi.waitFor(() => expect(ui.getUnauditedCount()).toBe(1))
    vi.unstubAllGlobals()
  })

  it('passes normalized vulnerability display options to the session', async () => {
    const ui = new InteractiveUI(npmInfo, { showPeerDependencyVulnerabilities: true })
    sessionMock.mockResolvedValue([])

    await openOnOnePackage(ui)

    const options = sessionMock.mock.calls[0][5]
    expect(options).toEqual({
      showPeerDependencyVulnerabilities: true,
      showOptionalDependencyVulnerabilities: false,
      cooldown: { heldCount: 0, unsupported: false },
      onlyPackages: [],
    })
  })

  it('passes the packages the run is limited to into the session, for its header', async () => {
    const ui = new InteractiveUI(npmInfo, { onlyPackages: ['react', '@babel/*'] })
    sessionMock.mockResolvedValue([])

    await openOnOnePackage(ui)

    expect(sessionMock.mock.calls[0][5]).toMatchObject({ onlyPackages: ['react', '@babel/*'] })
  })

  it('passes the inert-cooldown flag set by the runner into the session', async () => {
    const ui = new InteractiveUI(npmInfo)
    sessionMock.mockResolvedValue([])

    ui.setCooldownUnsupported(true)
    await openOnOnePackage(ui)

    expect(sessionMock.mock.calls[0][5]).toMatchObject({
      cooldown: { unsupported: true },
    })
  })

  it('keeps the cooldown status live after the session has already started', async () => {
    // The regression this shape exists for: the picker mounts BEFORE scanning, so the
    // runner only learns what was held once packages resolve. A value copied into the
    // session's options at mount time would stay at zero for the whole run and the
    // header would never admit the cooldown was holding anything.
    const ui = new InteractiveUI(npmInfo)
    sessionMock.mockResolvedValue([])

    await openOnOnePackage(ui)
    const options = sessionMock.mock.calls[0][5] as {
      cooldown: { heldCount: number; unsupported: boolean }
    }
    expect(options.cooldown).toEqual({ heldCount: 0, unsupported: false })

    ui.setCooldownHeldCount(4)
    ui.setCooldownUnsupported(true)

    expect(options.cooldown).toEqual({ heldCount: 4, unsupported: true })
  })

  it('passes the cooldown held count set by the runner into the session', async () => {
    const ui = new InteractiveUI(npmInfo)
    sessionMock.mockResolvedValue([])

    ui.setCooldownHeldCount(3)
    await openOnOnePackage(ui)

    expect(sessionMock.mock.calls[0][5]).toMatchObject({ cooldown: { heldCount: 3 } })
  })
})

describe('InteractiveUI selection state builders', () => {
  it('builds ready selection states from package info', () => {
    const ui = new InteractiveUI(npmInfo)

    const states = ui.createSelectionStates([makePackageInfo()])

    expect(states).toHaveLength(1)
    expect(states[0]).toMatchObject({ name: 'test-pkg' })
  })
})

describe('InteractiveUI.insertResolvedPackages', () => {
  const resolved = (name: string, overrides?: Partial<ReturnType<typeof makePackageInfo>>) => [
    makePackageInfo({ name, ...overrides }),
  ]

  /** These tests are about which rows reach the audit queue, not the requests it makes. */
  const stubAudit = (ui: InteractiveUI) =>
    vi.spyOn(ui, 'enqueueSecurityAudit').mockImplementation(() => {})

  /** A picker that opens over `selection` and stays open, as it does while packages stream in. */
  const openPicker = (ui: InteractiveUI, selection: SelectionList) => {
    sessionMock.mockImplementation(() => new Promise(() => {}))
    void ui.selectPackagesToUpgradeProgressive(
      selection,
      { resolved: 0, total: 1, failed: 0, isLoading: true },
      () => {}
    )
  }

  it('inserts outdated rows at their sorted position and audits only those rows', () => {
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList([makeSelectionState({ name: 'm-existing' })])
    const audit = stubAudit(ui)
    openPicker(ui, selection)
    audit.mockClear()

    ui.insertResolvedPackages(selection, resolved('a-fresh'))
    ui.insertResolvedPackages(selection, resolved('z-fresh'))

    expect(selection.items.map((s) => s.name)).toEqual(['a-fresh', 'm-existing', 'z-fresh'])
    expect(audit).toHaveBeenCalledTimes(2)
    const [queued, applyTo] = audit.mock.calls[0]
    expect(queued.map((s) => s.name)).toEqual(['a-fresh'])
    expect(applyTo).toBe(selection.items)
  })

  it('lists rows that arrive before the picker opens and audits them all when it does', () => {
    // The scan starts while the dirty-tree prompt waits; a declined prompt must not leave
    // audit requests holding the process open.
    const ui = new InteractiveUI(npmInfo)
    const audit = stubAudit(ui)
    const selection = new SelectionList()

    ui.insertResolvedPackages(selection, resolved('a-early'))
    ui.insertResolvedPackages(selection, resolved('b-early'))

    expect(selection.items.map((s) => s.name)).toEqual(['a-early', 'b-early'])
    expect(audit).not.toHaveBeenCalled()

    openPicker(ui, selection)

    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0]).toBe(selection.items)
  })

  it('skips rows already present by name, specifier, and type, and audits nothing', () => {
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList([
      makeSelectionState({ name: 'test-pkg', currentVersionSpecifier: '^1.0.0' }),
    ])
    const audit = stubAudit(ui)
    openPicker(ui, selection)
    audit.mockClear()

    ui.insertResolvedPackages(selection, resolved('test-pkg'))

    expect(selection.length).toBe(1)
    expect(audit).not.toHaveBeenCalled()
  })

  it('ignores an up-to-date package and skips the audit', () => {
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList()
    const audit = stubAudit(ui)
    openPicker(ui, selection)
    audit.mockClear()

    ui.insertResolvedPackages(selection, resolved('current-pkg', { isOutdated: false }))

    expect(selection.items).toEqual([])
    expect(audit).not.toHaveBeenCalled()
  })

  it('keeps a row for a package the cooldown emptied out, marked heldOnly', () => {
    // Not outdated — every newer version is inside the window — so it would normally
    // never reach the list. It is also the package the run most needs to be able to
    // show, so it gets a row that the filters keep hidden until `c`.
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList()

    ui.insertResolvedPackages(
      selection,
      resolved('held-pkg', {
        isOutdated: false,
        hasRangeUpdate: false,
        hasMajorUpdate: false,
        heldByCooldown: {
          version: '5.1.0',
          publishedAt: '2026-09-17T00:00:00.000Z',
          ageMinutes: 30,
          count: 1,
        },
      })
    )

    expect(selection.items).toHaveLength(1)
    expect(selection.items[0]).toMatchObject({ name: 'held-pkg', heldOnly: true })
    // Nothing to select: the existing gates read these two flags, so the row can never
    // be cycled onto an upgrade that does not exist.
    expect(selection.items[0].hasRangeUpdate).toBe(false)
    expect(selection.items[0].hasMajorUpdate).toBe(false)
  })

  it('keeps a row for a fresh installed version too, which the audit may find something in', () => {
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList()
    const installedInCooldown = { version: '5.0.0', ageMinutes: 30 }
    const upToDate = { isOutdated: false, hasRangeUpdate: false, hasMajorUpdate: false }

    ui.insertResolvedPackages(selection, resolved('fresh', { ...upToDate, installedInCooldown }))
    ui.insertResolvedPackages(selection, resolved('settled', upToDate))

    expect(selection.items).toMatchObject([{ name: 'fresh', heldOnly: true, installedInCooldown }])
  })

  it('does not mark an outdated package with a hold as heldOnly (it has a real row)', () => {
    const ui = new InteractiveUI(npmInfo)
    const selection = new SelectionList()

    ui.insertResolvedPackages(
      selection,
      resolved('partly-held', {
        isOutdated: true,
        heldByCooldown: {
          version: '9.9.9',
          publishedAt: '2026-09-17T00:00:00.000Z',
          ageMinutes: 30,
          count: 1,
        },
      })
    )

    expect(selection.items[0]).toMatchObject({ name: 'partly-held', heldOnly: false })
  })
})

describe('InteractiveUI.selectPackagesToUpgradeProgressive', () => {
  it('forwards streaming progress and the refresh attachment to the session', async () => {
    const ui = new InteractiveUI(npmInfo)
    const states = [makeSelectionState({ selectedOption: 'range' })]
    const progress = { resolved: 1, total: 2, failed: 0, isLoading: true }
    const attachRefresh = vi.fn()
    const hook = { refresh: vi.fn(), abort: vi.fn() }
    sessionMock.mockImplementation(
      async (selection, _pm, _renderer, _modal, _audit, _opts, onRefreshViewReady) => {
        onRefreshViewReady?.(hook)
        onRefreshViewReady?.(undefined)
        return selection.items
      }
    )

    const choices = await ui.selectPackagesToUpgradeProgressive(
      new SelectionList(states),
      progress,
      attachRefresh
    )

    expect(sessionMock).toHaveBeenCalledTimes(1)
    expect(sessionMock.mock.calls[0][0].items).toBe(states)
    expect(sessionMock.mock.calls[0][7]).toBe(progress)
    // The session's single hook is fanned out to the streaming caller once,
    // and revoked so the runner cannot retain a stale session.
    expect(attachRefresh).toHaveBeenCalledTimes(2)
    expect(attachRefresh).toHaveBeenLastCalledWith(undefined)
    expect(attachRefresh).toHaveBeenCalledWith(hook)
    expect(choices[0].targetVersion).toBe('^1.1.0')
  })
})

describe('InteractiveUI.confirmUpgrade', () => {
  let fake: FakeStdin
  let stdout: TerminalCapture
  let log: ReturnType<typeof vi.spyOn>
  let exitBaseline: number

  beforeEach(() => {
    fake = installFakeStdin()
    stdout = captureStdout({ columns: 100, rows: 30, isTTY: true })
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
    exitBaseline = process.listenerCount('exit')
  })

  afterEach(() => {
    log.mockRestore()
    stdout.restore()
    fake.restore()
    expect(process.listenerCount('exit')).toBe(exitBaseline)
  })

  it('fits the text to the window, and says what was still loading', async () => {
    const choices = [
      {
        name: 'demo-pkg',
        packageJsonPath: '/repo/package.json',
        dependencyType: 'dependencies' as const,
        upgradeType: 'range' as const,
        targetVersion: '^1.1.0',
        currentVersionSpecifier: '^1.0.0',
      },
    ]
    stdout.restore()
    stdout = captureStdout({ columns: 60, rows: 4, isTTY: true })
    const promise = new InteractiveUI(npmInfo).confirmUpgrade(choices, { count: 3, total: 60 })
    await fake.sendKeys('y')
    await promise

    const lines = stripVTControlCharacters(String(log.mock.calls[0][0])).split('\n')
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(60)
    const text = lines.join(' ')
    expect(text).toContain('Not included: 3 of 60 packages, still loading')
    expect(text).toContain('Scroll up')
  })

  it('resolves true on y', async () => {
    const promise = new InteractiveUI(npmInfo).confirmUpgrade([])

    await fake.sendKeys('y')

    await expect(promise).resolves.toBe(true)
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
  })

  it('resolves null on n to return to selection', async () => {
    const promise = new InteractiveUI(npmInfo).confirmUpgrade([])

    await fake.sendKeys('n')

    await expect(promise).resolves.toBeNull()
  })

  it('resolves false on escape', async () => {
    const promise = new InteractiveUI(npmInfo).confirmUpgrade([])

    // A bare ESC is only decoded after readline's 25ms escapeCodeTimeout.
    await fake.sendKeys('\x1b', 50)

    await expect(promise).resolves.toBe(false)
  })

  it('falls back to the line prompt when raw mode is unavailable', async () => {
    const startSpy = vi.spyOn(TerminalInput, 'startKeypressSession').mockImplementation(() => {
      throw new Error('no tty')
    })
    const promptSpy = vi.spyOn(TerminalInput, 'promptForConfirmation').mockResolvedValue(true)

    try {
      await expect(new InteractiveUI(npmInfo).confirmUpgrade([])).resolves.toBe(true)
      expect(promptSpy).toHaveBeenCalledWith('Proceed with upgrade? [Y/n] ')
    } finally {
      promptSpy.mockRestore()
      startSpy.mockRestore()
    }
  })

  it('resolves false when the line-prompt fallback itself fails', async () => {
    const startSpy = vi.spyOn(TerminalInput, 'startKeypressSession').mockImplementation(() => {
      throw new Error('no tty')
    })
    const promptSpy = vi
      .spyOn(TerminalInput, 'promptForConfirmation')
      .mockRejectedValue(new Error('stdin closed'))

    try {
      await expect(new InteractiveUI(npmInfo).confirmUpgrade([])).resolves.toBe(false)
    } finally {
      promptSpy.mockRestore()
      startSpy.mockRestore()
    }
  })
})

describe('InteractiveUI refresh plumbing', () => {
  it('stores the refresh hook handed out by the session', async () => {
    const ui = new InteractiveUI(npmInfo)
    const refresh = vi.fn()
    sessionMock.mockImplementation(
      async (selection, _pm, _renderer, _modal, _audit, _opts, onRefreshViewReady) => {
        onRefreshViewReady?.({ refresh, abort: vi.fn() })
        return selection.items
      }
    )

    await openOnOnePackage(ui)

    // The stored hook is what the audit refresh path calls.
    const enqueueSpy = vi
      .spyOn(
        (ui as unknown as { vulnerabilityAuditController: { enqueueStates: unknown } })
          .vulnerabilityAuditController,
        'enqueueStates' as never
      )
      .mockImplementation(((_states: unknown, onUpdate?: () => void) => {
        onUpdate?.()
      }) as never)

    ui.enqueueSecurityAudit([makeSelectionState({ name: 'audited' })])

    expect(enqueueSpy).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  describe('prefetchSecurityAudit', () => {
    const spyOnAudit = (ui: InteractiveUI) => {
      const controller = (
        ui as unknown as {
          vulnerabilityAuditController: { prefetch: unknown; enqueueStates: unknown }
        }
      ).vulnerabilityAuditController
      return {
        prefetch: vi.spyOn(controller, 'prefetch' as never).mockImplementation((() => {}) as never),
        enqueue: vi
          .spyOn(controller, 'enqueueStates' as never)
          .mockImplementation((() => {}) as never),
      }
    }
    const openPicker = (ui: InteractiveUI) => {
      sessionMock.mockImplementation(() => new Promise(() => {}))
      void ui.selectPackagesToUpgradeProgressive(
        new SelectionList([makeSelectionState({ name: 'listed' })]),
        { resolved: 0, total: 1, failed: 0, isLoading: true },
        () => {}
      )
    }
    const declared = [{ name: 'next', version: '^1.0.0' }]

    it('hands the declared versions to the audit controller as one prefetch', () => {
      const ui = new InteractiveUI(npmInfo)
      const audit = spyOnAudit(ui)
      openPicker(ui)

      ui.prefetchSecurityAudit(declared)

      expect(audit.prefetch).toHaveBeenCalledExactlyOnceWith(declared)
    })

    it('tells the audit controller when the run is done with it', () => {
      const ui = new InteractiveUI(npmInfo)
      const controller = (ui as unknown as { vulnerabilityAuditController: { stop: () => void } })
        .vulnerabilityAuditController
      const stop = vi.spyOn(controller, 'stop')

      ui.stopSecurityAudit()

      expect(stop).toHaveBeenCalledOnce()
    })

    it('passes on what the audit found about them', async () => {
      const ui = new InteractiveUI(npmInfo, { audit: false })
      ui.prefetchSecurityAudit(declared)
      expect(await ui.getDeclaredAudit()).toBeNull()
    })

    it('holds a prefetch made before the picker opens and sends it ahead of the queued rows', () => {
      const ui = new InteractiveUI(npmInfo)
      const audit = spyOnAudit(ui)

      ui.prefetchSecurityAudit(declared)
      expect(audit.prefetch).not.toHaveBeenCalled()

      openPicker(ui)

      expect(audit.prefetch).toHaveBeenCalledExactlyOnceWith(declared)
      expect(audit.prefetch.mock.invocationCallOrder[0]).toBeLessThan(
        audit.enqueue.mock.invocationCallOrder[0]
      )
    })

    it('sends a held prefetch only once when the picker opens again', () => {
      const ui = new InteractiveUI(npmInfo)
      const audit = spyOnAudit(ui)

      ui.prefetchSecurityAudit(declared)
      openPicker(ui)
      openPicker(ui)

      expect(audit.prefetch).toHaveBeenCalledTimes(1)
    })
  })

  it('stores the refresh hook in the progressive flow too', async () => {
    const ui = new InteractiveUI(npmInfo)
    const refresh = vi.fn()
    sessionMock.mockImplementation(
      async (selection, _pm, _renderer, _modal, _audit, _opts, onRefreshViewReady) => {
        onRefreshViewReady?.({ refresh, abort: vi.fn() })
        return selection.items
      }
    )

    const states = [makeSelectionState({ selectedOption: 'range' })]
    const attachRefresh = vi.fn()
    await ui.selectPackagesToUpgradeProgressive(
      new SelectionList(states),
      { resolved: 1, total: 1, failed: 0, isLoading: true },
      attachRefresh
    )
    expect(attachRefresh).toHaveBeenCalledWith({ refresh, abort: expect.any(Function) })

    expect(sessionMock).toHaveBeenCalledTimes(1)
  })
})

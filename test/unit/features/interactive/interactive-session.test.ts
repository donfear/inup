import { stat } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VulnerabilityAuditController } from '../../../../src/features/audit'
import { getPerformanceTracker } from '../../../../src/features/debug'
import type { PackageInfoModalController } from '../../../../src/features/interactive/controllers'
import { UIRenderer } from '../../../../src/features/interactive/renderer'
import {
  type InteractiveSessionHandle,
  runInteractiveSession,
} from '../../../../src/features/interactive/session/interactive-session'
import { SelectionList } from '../../../../src/features/interactive/session/selection-list'
import { themeNames } from '../../../../src/features/interactive/themes'
import { configManager } from '../../../../src/shared/config/user-config'
import { CursorUtils, TerminalInput } from '../../../../src/shared/terminal'
import { stripAnsi } from '../../../../src/shared/terminal/text'
import type {
  PackageLoadProgress,
  PackageManagerInfo,
  PackageSelectionState,
  VulnerabilityDisplayOptions,
} from '../../../../src/shared/types'
import { makeSelectionState } from '../../../fixtures/selection-state-factory'
import { type FakeStdin, installFakeStdin } from '../../../helpers/fake-stdin'
import { screenOf } from '../../../helpers/screen'
import { captureStdout, type TerminalCapture } from '../../../helpers/terminal-capture'

// The session reads and persists view filters and themes through the
// configManager singleton — it must be mocked or tests would write the
// user's real ~/.config/inup/config.json.
vi.mock('../../../../src/shared/config/user-config', () => ({
  configManager: {
    getTheme: vi.fn(() => null),
    setTheme: vi.fn(),
    getFilters: vi.fn(() => null),
    setFilters: vi.fn(),
  },
}))

const npmInfo: PackageManagerInfo = {
  name: 'npm',
  displayName: 'npm',
  lockFile: 'package-lock.json',
  workspaceFile: null,
  installCommand: 'npm install',
}

const displayOptions: Required<VulnerabilityDisplayOptions> = {
  showPeerDependencyVulnerabilities: false,
  showOptionalDependencyVulnerabilities: false,
}

function makeControllers() {
  const packageInfoModalController = {
    cancel: vi.fn(),
    hydrate: vi.fn().mockResolvedValue(null),
    getVersionCount: vi.fn(() => 0),
    loadVersionAtIndex: vi.fn(),
    navigateVersion: vi.fn(() => -1),
    isVersionLoaded: vi.fn(() => true),
  }
  const vulnerabilityAuditController = {
    getProgress: vi.fn(() => ({ total: 0, completed: 0, isRunning: false, hasData: false })),
    enqueueStates: vi.fn(),
    getCachedSummary: vi.fn(() => undefined),
  }
  return { packageInfoModalController, vulnerabilityAuditController }
}

function startSession(
  states: PackageSelectionState[],
  extras: {
    onRefreshViewReady?: (refresh: (() => void) | undefined) => void
    onSessionReady?: (session: InteractiveSessionHandle | undefined) => void
    attachRefresh?: (refresh: () => void) => void
    loadingProgress?: PackageLoadProgress
    renderer?: UIRenderer
    options?: VulnerabilityDisplayOptions
  } = {}
) {
  const controllers = makeControllers()
  const selection = new SelectionList(states)
  const promise = runInteractiveSession(
    selection,
    npmInfo,
    extras.renderer ?? new UIRenderer(),
    controllers.packageInfoModalController as unknown as PackageInfoModalController,
    controllers.vulnerabilityAuditController as unknown as VulnerabilityAuditController,
    extras.options ?? displayOptions,
    (session) => {
      extras.onSessionReady?.(session)
      const refresh = session?.refresh
      extras.onRefreshViewReady?.(refresh)
      // InteractiveUI fans the same hook out to the streaming runner.
      if (refresh) extras.attachRefresh?.(refresh)
    },
    extras.loadingProgress
  )
  return { promise, selection, ...controllers }
}

/** The last package-list frame the renderer was asked for, by name instead of position. */
function lastFrame(render: ReturnType<typeof vi.spyOn<UIRenderer, 'renderInterface'>>) {
  const call = render.mock.lastCall!
  return {
    states: call[0],
    row: call[1],
    scroll: call[2],
    searching: call[6],
    query: call[7],
    options: call[12],
  }
}

/** Keys are drawn once those that came with them are handled, before this settles. */
const drawn = () => new Promise<void>((resolve) => setImmediate(resolve))

let fake: FakeStdin
let stdout: TerminalCapture
let exitListenerBaseline: number
let sigwinchBaseline: number

beforeEach(() => {
  fake = installFakeStdin()
  stdout = captureStdout({ columns: 100, rows: 30, isTTY: true })
  exitListenerBaseline = process.listenerCount('exit')
  sigwinchBaseline = process.listenerCount('SIGWINCH')
  vi.mocked(configManager.setFilters).mockClear()
  vi.mocked(configManager.setTheme).mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  stdout.restore()
  fake.restore()
  // A finished session must not leak process-level listeners.
  expect(process.listenerCount('exit')).toBe(exitListenerBaseline)
  expect(process.listenerCount('SIGWINCH')).toBe(sigwinchBaseline)
})

describe('runInteractiveSession lifecycle', () => {
  it.each(['discovering', 'collecting'] as const)(
    'renders %s before any package arrives and quits cleanly',
    async (phase) => {
      const { promise } = startSession([], {
        loadingProgress: {
          phase,
          packageJsonFiles: 3,
          discovered: 0,
          resolved: 0,
          total: 0,
          failed: 0,
          isLoading: true,
        },
      })
      const frame = stripAnsi(stdout.output())
      expect(frame).toContain('inup')
      expect(frame).toContain(
        phase === 'discovering' ? 'Scanning for package.json' : 'Reading dependencies from 3'
      )
      expect(frame).not.toContain('Showing all 0 packages')
      await fake.sendKeys('\r')
      expect(fake.stdin.listenerCount('keypress')).toBeGreaterThan(0)
      await fake.sendKeys('q')
      expect(await promise).toEqual([])
      expect(stdout.output()).toContain('\x1b[?1049l')
      expect(fake.stdin.listenerCount('keypress')).toBe(0)
    }
  )

  it('abort releases the terminal, revokes the handle, and rejects once', async () => {
    const handles: Array<InteractiveSessionHandle | undefined> = []
    const { promise } = startSession([], { onSessionReady: (handle) => handles.push(handle) })
    const handle = handles[0]!
    const error = new Error('scan failed')
    const rejected = expect(promise).rejects.toBe(error)
    handle.refresh()
    handle.abort(error)
    await rejected
    expect(handles).toEqual([handle, undefined])
    expect(stdout.output()).toContain('\x1b[?1049l')
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
    expect(fake.stdin.setRawMode).toHaveBeenLastCalledWith(false)
    stdout.clear()
    handle.abort(new Error('late failure'))
    handle.refresh()
    expect(stdout.output()).toBe('')
  })
  it('confirms a pre-selected package on Enter and restores the terminal', async () => {
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('\r')
    const result = await promise

    expect(result).toBe(states)
    expect(result[0].selectedOption).toBe('latest')
    expect(stdout.output()).toContain('\x1b[?1049h') // alternate screen claimed
    expect(stdout.output()).toContain('\x1b[?1049l') // ...and released
    expect(configManager.setFilters).toHaveBeenCalledTimes(1)
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
  })

  it('renders the package list into the alternate screen', async () => {
    const states = [makeSelectionState({ name: 'render-me', selectedOption: 'latest' })]
    const { promise } = startSession(states)

    expect(stripAnsi(stdout.output())).toContain('render-me')

    await fake.sendKeys('\r')
    await promise
  })

  it('selects a package by keyboard and resolves with the selection', async () => {
    const states = [makeSelectionState({ name: 'pkg-a' }), makeSelectionState({ name: 'pkg-b' })]
    const { promise } = startSession(states)

    await fake.sendKeys('\x1b[B') // down to pkg-b
    await fake.sendKeys(' ') // toggle selection (the in-range update)
    await fake.sendKeys('\r') // confirm

    const result = await promise
    expect(result[0].selectedOption).toBe('none')
    expect(result[1].selectedOption).toBe('range')
  })

  it('counts selections the current filter hides in the status line', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = [
      makeSelectionState({ name: 'pkg-a' }),
      makeSelectionState({ name: 'pkg-b', type: 'devDependencies' }),
    ]
    const { promise } = startSession(states, { renderer })

    await fake.sendKeys('\x1b[B') // down to pkg-b
    await fake.sendKeys(' ')
    await fake.sendKeys('d') // hide devDependencies

    expect(lastFrame(render).states).toEqual([states[0]])
    expect(lastFrame(render).options?.selectedCount).toBe(1)
    expect(stripAnsi(stdout.output())).toContain('1 selected (1 hidden)')

    await fake.sendKeys('\r')
    expect((await promise)[1].selectedOption).toBe('range')
  })

  it('clears every selection when cancelled with Ctrl+C', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const states = [
      makeSelectionState({ name: 'pkg-a', selectedOption: 'latest' }),
      makeSelectionState({ name: 'pkg-b', selectedOption: 'range' }),
    ]
    const { promise, packageInfoModalController } = startSession(states)

    await fake.sendKeys('\x03')

    const result = await promise
    expect(result.every((s) => s.selectedOption === 'none')).toBe(true)
    expect(packageInfoModalController.cancel).toHaveBeenCalled()
    expect(exit).toHaveBeenCalledWith(130)
    exit.mockRestore()
  })

  it('quits with q without exiting the process, so a normal quit still exits 0', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const { promise } = startSession([makeSelectionState({ selectedOption: 'latest' })])

    await fake.sendKeys('q')

    expect((await promise).every((s) => s.selectedOption === 'none')).toBe(true)
    expect(exit).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('starts a vulnerability audit whose progress callback re-renders until resolved', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise, vulnerabilityAuditController } = startSession(states, { renderer })

    expect(vulnerabilityAuditController.enqueueStates).toHaveBeenCalledWith(
      states,
      expect.any(Function)
    )
    const onUpdate = vulnerabilityAuditController.enqueueStates.mock.calls[0][1] as () => void

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const framesBefore = render.mock.calls.length
    stdout.clear()
    onUpdate()
    expect(render).toHaveBeenCalledTimes(framesBefore) // coalesced, never immediate
    vi.advanceTimersByTime(16)
    expect(render).toHaveBeenCalledTimes(framesBefore + 1)
    // Nothing on screen changed, so the diffed frame wrote nothing.
    expect(stdout.output()).toBe('')
    vi.useRealTimers()

    await fake.sendKeys('\r')
    await promise

    const framesAtExit = render.mock.calls.length
    onUpdate() // after resolution the callback must be inert
    expect(render).toHaveBeenCalledTimes(framesAtExit)
  })

  it('hands out one refresh hook, shared by arrivals and audits, and revokes it on finalize', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const refreshCalls: Array<(() => void) | undefined> = []
    const attached: Array<() => void> = []
    const states = [makeSelectionState({ selectedOption: 'latest' })]

    const { promise } = startSession(states, {
      renderer,
      onRefreshViewReady: (refresh) => refreshCalls.push(refresh),
      attachRefresh: (refresh) => attached.push(refresh),
    })

    expect(refreshCalls).toHaveLength(1)
    expect(refreshCalls[0]).toBeTypeOf('function')
    expect(attached).toEqual([refreshCalls[0]])

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const framesBefore = render.mock.calls.length
    refreshCalls[0]!()
    vi.advanceTimersByTime(16)
    expect(render).toHaveBeenCalledTimes(framesBefore + 1)
    vi.useRealTimers()

    await fake.sendKeys('\r')
    await promise

    expect(refreshCalls).toEqual([expect.any(Function), undefined])
  })

  it('re-renders when the terminal is resized', async () => {
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise } = startSession(states)

    stdout.clear()
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 40 })
    process.emit('SIGWINCH')

    expect(stdout.output()).not.toBe('')

    await fake.sendKeys('\r')
    await promise
  })
})

describe('runInteractiveSession modals', () => {
  it('opens and closes the package info modal with i', async () => {
    const states = [makeSelectionState({ name: 'info-pkg', selectedOption: 'latest' })]
    const { promise, packageInfoModalController } = startSession(states)

    await fake.sendKeys('i')
    expect(packageInfoModalController.hydrate).toHaveBeenCalledWith(states[0])
    expect(stripAnsi(stdout.output())).toContain('info-pkg')

    await fake.sendKeys('i')
    expect(packageInfoModalController.cancel).toHaveBeenCalled()

    await fake.sendKeys('\r')
    await promise
  })

  it('scrolls the info modal viewport without crashing', async () => {
    const states = [makeSelectionState({ name: 'scroll-pkg', selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('i')
    await fake.sendKeys('\x1b[B') // scroll down inside the modal
    await fake.sendKeys('\x1b[A') // and back up
    await fake.sendKeys('i')

    await fake.sendKeys('\r')
    await promise
  })

  it('shows and hides the help overlay with ?', async () => {
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('?')
    expect(stripAnsi(stdout.output())).toContain('Keyboard Shortcuts')

    await fake.sendKeys('\x1b[B') // scroll the overlay without crashing
    await fake.sendKeys('?')

    await fake.sendKeys('\r')
    await promise
  })

  it('shows the performance modal with ! and scrolls it', async () => {
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('!')
    expect(stripAnsi(stdout.output())).toContain('⚡ Performance')

    await fake.sendKeys('\x1b[B')
    await fake.sendKeys('!')

    await fake.sendKeys('\r')
    await promise
  })

  it('previews and confirms a theme through the theme modal', async () => {
    const states = [makeSelectionState({ selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('t')
    await fake.sendKeys('\x1b[B') // preview the next theme
    await fake.sendKeys('\r') // confirm it

    expect(configManager.setTheme).toHaveBeenCalledWith(themeNames[1])

    await fake.sendKeys('\r')
    await promise
  })

  it('ignores i when the search leaves no package under the cursor', async () => {
    const states = [makeSelectionState({ name: 'pkg-a' })]
    const { promise, packageInfoModalController } = startSession(states)
    let settled = false
    void promise.then(() => {
      settled = true
    })

    await fake.sendKeys('/zzz\r') // search, apply, no matches
    await fake.sendKeys('i')
    expect(packageInfoModalController.hydrate).not.toHaveBeenCalled()

    // No hidden modal is swallowing keys: the first q quits.
    await fake.sendKeys('q')
    expect(settled).toBe(true)
    expect(await promise).toEqual([expect.objectContaining({ selectedOption: 'none' })])
  })
})

describe('runInteractiveSession search', () => {
  it('types a scoped name, slash included, without toggling any filter', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = [
      makeSelectionState({ name: '@types/node', type: 'devDependencies' }),
      makeSelectionState({ name: 'node-fetch' }),
    ]
    const { promise } = startSession(states, { renderer })

    await fake.sendKeys('/@types/node')
    expect(lastFrame(render)).toMatchObject({ searching: true, query: '@types/node' })
    expect(lastFrame(render).states.map((s) => s.name)).toEqual(['@types/node'])

    await fake.sendKeys('\r') // apply keeps the query
    expect(lastFrame(render)).toMatchObject({ searching: false, query: '@types/node' })

    await fake.sendKeys('q')
    await promise
    // Letters of the query never reached the d/p/o toggles, so nothing odd persists.
    expect(configManager.setFilters).toHaveBeenCalledWith({
      showDependencies: true,
      showDevDependencies: true,
      showPeerDependencies: true,
      showOptionalDependencies: true,
      showOnlyVulnerable: false,
      showCooldownHeld: false,
    })
  })
})

describe('runInteractiveSession startup failures', () => {
  it('rejects initial rendering failures after restoring raw mode and the alternate screen', async () => {
    const renderer = new UIRenderer()
    vi.spyOn(renderer, 'renderInterface').mockImplementation(() => {
      throw new Error('first frame failed')
    })
    const { promise } = startSession([], { renderer })
    await expect(promise).rejects.toThrow('first frame failed')
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
    expect(fake.stdin.setRawMode).toHaveBeenLastCalledWith(false)
    expect(stdout.output()).toContain('\x1b[?1049l')
  })
  // There is no line-based picker to fall back to. Resolving would read as "nothing selected"
  // and exit 0, so the run must fail and say why.
  it('rejects with the reason and the headless alternatives when raw mode is unavailable', async () => {
    const startSpy = vi.spyOn(TerminalInput, 'startKeypressSession').mockImplementation(() => {
      throw new Error('setRawMode EIO')
    })
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const refreshCalls: Array<(() => void) | undefined> = []

    try {
      const states = [makeSelectionState({ selectedOption: 'range' })]
      const { promise } = startSession(states, {
        onRefreshViewReady: (refresh) => refreshCalls.push(refresh),
      })

      const error = await promise.then(
        () => undefined,
        (reason: unknown) => reason
      )

      expect(error).toBeInstanceOf(Error)
      const { message, cause } = error as Error
      expect(message).toContain('needs an interactive terminal')
      expect(message).toContain('setRawMode EIO')
      expect(message).toContain('--json')
      expect(message).toContain('--check')
      expect(cause).toBeInstanceOf(Error)
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('fallback interface'))
      expect(refreshCalls).toEqual([expect.any(Function), undefined])
      expect(stdout.output()).toContain('\x1b[?1049l') // alt screen released on failure
    } finally {
      log.mockRestore()
      startSpy.mockRestore()
    }
  })

  it('rejects cleanly when even claiming the alternate screen fails', async () => {
    const enterSpy = vi.spyOn(CursorUtils, 'enterAlternateScreen').mockImplementation(() => {
      throw 'not a terminal'
    })

    try {
      const states = [makeSelectionState({ selectedOption: 'range' })]
      const { promise } = startSession(states)

      await expect(promise).rejects.toThrow(/needs an interactive terminal \(not a terminal\)/)
      // The alternate screen was never claimed, so it must not be "released".
      expect(stdout.output()).not.toContain('\x1b[?1049l')
    } finally {
      enterSpy.mockRestore()
    }
  })
})

describe('runInteractiveSession edge paths', () => {
  it('renders every modal with fallback dimensions when the terminal reports no size', async () => {
    stdout.restore()
    stdout = captureStdout({ columns: 0, rows: 0, isTTY: true })

    const states = [makeSelectionState({ name: 'fallback-pkg', selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('t') // theme modal
    await fake.sendKeys('\r') // confirm current theme
    await fake.sendKeys('?') // help modal
    await fake.sendKeys('?')
    await fake.sendKeys('!') // performance modal
    await fake.sendKeys('!')
    await fake.sendKeys('i') // info modal
    await fake.sendKeys('i')
    await fake.sendKeys('\r')
    await promise

    expect(stripAnsi(stdout.output())).toContain('fallback-pkg')
  })

  it('omits scroll hints when the modals fit a tall terminal', async () => {
    stdout.restore()
    stdout = captureStdout({ columns: 120, rows: 100, isTTY: true })

    const states = [makeSelectionState({ name: 'tall-pkg', selectedOption: 'latest' })]
    const { promise } = startSession(states)

    await fake.sendKeys('?')
    await fake.sendKeys('?')
    await fake.sendKeys('!')
    await fake.sendKeys('!')
    await fake.sendKeys('i')
    await fake.sendKeys('\t') // switch to the Used-by tab
    await fake.sendKeys('\t') // and back to Info
    await fake.sendKeys('i')
    await fake.sendKeys('\r')
    await promise

    expect(stripAnsi(stdout.output())).toContain('tall-pkg')
  })

  it('shows the scroll hint for long release notes and re-paints embedded resets', async () => {
    const noisyNotes = [
      '## Changes',
      `- includes a raw \x1b[0m reset escape`,
      ...Array.from({ length: 60 }, (_, i) => `- change number ${i}`),
    ].join('\n')
    const states = [
      makeSelectionState({
        name: 'notes-pkg',
        selectedOption: 'latest',
        releaseNotesVersions: ['9.9.9'],
        releaseNotesLoaded: new Map([['9.9.9', noisyNotes]]),
        releaseNotesViewIndex: 0,
      }),
    ]
    const { promise } = startSession(states)

    await fake.sendKeys('i', 20)
    await fake.sendKeys('\x1b[B') // scroll inside the modal
    await fake.sendKeys('i')
    await fake.sendKeys('\r')
    await promise

    expect(stripAnsi(stdout.output())).toContain('change number')
  })

  it('ignores refresh callbacks that arrive after the session resolved', async () => {
    const refreshCalls: Array<(() => void) | undefined> = []
    const attached: Array<() => void> = []
    const states = [makeSelectionState({ selectedOption: 'latest' })]

    const { promise } = startSession(states, {
      onRefreshViewReady: (refresh) => refreshCalls.push(refresh),
      attachRefresh: (refresh) => attached.push(refresh),
    })

    await fake.sendKeys('\r')
    await promise

    stdout.clear()
    refreshCalls[0]!()
    attached[0]()
    expect(stdout.output()).toBe('')
  })
})

describe('a key typed before the picker opened', () => {
  it('is heard even when there is nothing to show from the start', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    fake.stdin.write('\x03')

    const { promise } = startSession([], {
      loadingProgress: { phase: 'done', resolved: 0, total: 0, failed: 0, isLoading: false },
    })
    await promise

    expect(exit).toHaveBeenCalledWith(130)
    exit.mockRestore()
  })

  it('is heard when it arrives while the program is too busy to read it', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    const { promise } = startSession([], {
      loadingProgress: { phase: 'done', resolved: 0, total: 0, failed: 0, isLoading: false },
    })
    // Delivered with the next look at the inputs, which comes after the timers that are due.
    stat(__filename, () => fake.stdin.write('\x03'))
    const busyUntil = Date.now() + 40
    while (Date.now() < busyUntil);
    await promise

    expect(exit).toHaveBeenCalledWith(130)
    exit.mockRestore()
  })

  it('cannot be lost to the saving of the filters: the terminal is given back first', async () => {
    let rawAtSave: unknown
    vi.mocked(configManager.setFilters).mockImplementationOnce(() => {
      rawAtSave = fake.stdin.setRawMode.mock.lastCall?.[0]
    })
    const { promise } = startSession([], {
      loadingProgress: { phase: 'done', resolved: 0, total: 0, failed: 0, isLoading: false },
    })
    await promise

    expect(rawAtSave).toBe(false)
  })
})

describe('progressive rendering', () => {
  it('coalesces background arrivals and lets keyboard input consume a pending frame', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    let refresh!: () => void
    const states = [makeSelectionState({ name: 'a' }), makeSelectionState({ name: 'b' })]
    const { promise } = startSession(states, {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    render.mockClear()
    for (let i = 0; i < 10; i++) refresh()
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(15)
    expect(render).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(render).toHaveBeenCalledTimes(1)

    refresh()
    fake.stdin.emit('keypress', '', { name: 'down' })
    await drawn()
    expect(render).toHaveBeenCalledTimes(2)
    expect(lastFrame(render).row).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(16)
    expect(render).toHaveBeenCalledTimes(2)
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    await drawn()
    refresh()
    fake.stdin.emit('keypress', '', { name: 'return' })
    await drawn()
    expect((await promise)[1].selectedOption).toBe('range')
    expect(vi.getTimerCount()).toBe(0)
    const frames = render.mock.calls.length
    refresh()
    vi.advanceTimersByTime(100)
    expect(render).toHaveBeenCalledTimes(frames)
  })

  it('keeps focused/scrolled rows and selections fixed as packages append and loading completes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = Array.from({ length: 35 }, (_, i) =>
      makeSelectionState({ name: `pkg-${String(i).padStart(2, '0')}` })
    )
    const originals = [...states]
    const progress = { discovered: 40, total: 40, resolved: 35, failed: 0, isLoading: true }
    let refresh!: () => void
    const { promise, selection } = startSession(states, {
      renderer,
      loadingProgress: progress,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    for (let i = 0; i < 28; i++) fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    await drawn()
    const { row, scroll } = lastFrame(render)
    expect(scroll).toBeGreaterThan(0)
    for (let i = 35; i < 40; i++) {
      selection.insert([makeSelectionState({ name: `pkg-${i}` })])
      refresh()
    }
    vi.advanceTimersByTime(16)
    expect(lastFrame(render).row).toBe(row)
    expect(lastFrame(render).scroll).toBe(scroll)
    for (const [index, state] of originals.entries()) expect(states[index]).toBe(state)
    expect(states[row].selectedOption).toBe('range')

    stdout.clear()
    progress.resolved = 40
    progress.isLoading = false
    refresh()
    vi.advanceTimersByTime(16)
    expect(stdout.output()).not.toBe('')
    expect(stripAnsi(stdout.output())).not.toContain('Loading packages...')
    fake.stdin.emit('keypress', '', { name: 'return' })
    await drawn()
    expect(await promise).toBe(states)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('re-fits column widths only when a wider row arrives or the terminal resizes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const widths = () => lastFrame(render).options!.columnWidths
    const states = [makeSelectionState({ selectedOption: 'range' })]
    let refresh!: () => void
    const { promise, selection, vulnerabilityAuditController } = startSession(states, {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    const original = widths()
    fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', '', { name: 'right' })
    await drawn()
    expect(widths()).toBe(original)
    selection.insert([
      makeSelectionState({
        name: 'z',
        type: 'devDependencies',
        currentVersionSpecifier: '^16.0.0-preview.10',
      }),
    ])
    refresh()
    vi.advanceTimersByTime(16)
    const widened = widths()
    expect(widened).not.toBe(original)
    expect(widened.current).toBeGreaterThan(original.current)
    // Filtering narrows the rows on screen but never moves the columns.
    fake.stdin.emit('keypress', 'd', { name: 'd' })
    await drawn()
    expect(widths()).toBe(widened)
    Object.defineProperty(process.stdout, 'columns', { configurable: true, value: 120 })
    process.emit('SIGWINCH')
    const resized = widths()
    expect(resized).not.toBe(widened)
    // Audit results change badges, never version columns: no remeasure.
    const onAudit = vulnerabilityAuditController.enqueueStates.mock.calls[0][1] as () => void
    onAudit()
    vi.advanceTimersByTime(16)
    expect(widths()).toBe(resized)
    fake.stdin.emit('keypress', '', { name: 'return' })
    await promise
  })

  it('keeps the focused package under the cursor, on the same screen line, as rows insert above', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = Array.from({ length: 35 }, (_, i) =>
      makeSelectionState({ name: `pkg-${String(i).padStart(2, '0')}` })
    )
    let refresh!: () => void
    const { promise, selection } = startSession(states, {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    for (let i = 0; i < 28; i++) fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    await drawn()
    const { states: before, row, scroll } = lastFrame(render)
    const focused = before[row]
    expect(focused.name).toBe('pkg-28')
    expect(scroll).toBeGreaterThan(0)

    // Two rows sort before every pkg-*: both land above the cursor.
    selection.insert([makeSelectionState({ name: 'aaa-0' }), makeSelectionState({ name: 'aaa-1' })])
    refresh()
    vi.advanceTimersByTime(16)

    const { states: visible, row: newRow, scroll: newScroll } = lastFrame(render)
    expect(visible[newRow]).toBe(focused)
    expect(newRow).toBe(row + 2)
    expect(newScroll).toBe(scroll + 2) // same screen line
    expect(newRow - newScroll).toBe(row - scroll)

    // The next keypress acts on the focused package, not on a stale index.
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    await drawn()
    expect(focused.selectedOption).toBe('none')
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    await drawn()
    expect(focused.selectedOption).toBe('range')
    fake.stdin.emit('keypress', '', { name: 'return' })
    await drawn()
    expect((await promise)[newRow]).toBe(focused)
  })

  it('lets the list grow visibly while the viewport is at the top', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const states = [
      makeSelectionState({ name: 'b' }),
      makeSelectionState({ name: 'c' }),
      makeSelectionState({ name: 'd' }),
    ]
    let refresh!: () => void
    const { promise, selection } = startSession(states, {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', '', { name: 'down' })
    await drawn()
    const focused = lastFrame(render).states[2]
    expect(focused.name).toBe('d')

    selection.insert([makeSelectionState({ name: 'a' })])
    refresh()
    vi.advanceTimersByTime(16)

    const { states: visible, row, scroll } = lastFrame(render)
    expect(visible.map((s) => s.name)).toEqual(['a', 'b', 'c', 'd'])
    expect(visible[row]).toBe(focused)
    expect(row).toBe(3)
    expect(scroll).toBe(0)
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    fake.stdin.emit('keypress', '', { name: 'return' })
    await drawn()
    expect(focused.selectedOption).toBe('range')
    await promise
  })

  it('pins the cursor to the top row until the user touches the keyboard', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    let refresh!: () => void
    const { promise, selection } = startSession([makeSelectionState({ name: 'm' })], {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })

    selection.insert([makeSelectionState({ name: 'a' })])
    refresh()
    vi.advanceTimersByTime(16)

    const { states: visible, row } = lastFrame(render)
    expect(row).toBe(0)
    expect(visible[0].name).toBe('a')
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    fake.stdin.emit('keypress', '', { name: 'return' })
    await drawn()
    expect(visible[0].selectedOption).toBe('range')
    await promise
  })

  it('keeps an open info modal on its package when rows insert above it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    const modal = vi.spyOn(renderer, 'renderPackageInfoModal')
    const states = [makeSelectionState({ name: 'b' }), makeSelectionState({ name: 'c' })]
    let refresh!: () => void
    const { promise, selection } = startSession(states, {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', 'i', { name: 'i' })
    await drawn()
    await Promise.resolve() // hydrate resolves
    await Promise.resolve()
    vi.advanceTimersByTime(16)
    expect(modal.mock.lastCall![0].name).toBe('c')

    selection.insert([makeSelectionState({ name: 'a' })])
    refresh()
    vi.advanceTimersByTime(16)
    expect(modal.mock.lastCall![0].name).toBe('c')

    fake.stdin.emit('keypress', 'i', { name: 'i' })
    fake.stdin.emit('keypress', ' ', { name: 'space' })
    fake.stdin.emit('keypress', '', { name: 'return' })
    await promise
  })

  it('writes only the lines that changed once a full frame is on screen', async () => {
    const states = Array.from({ length: 5 }, (_, i) => makeSelectionState({ name: `pkg-${i}` }))
    const { promise } = startSession(states)
    const fullFrame = stdout.output()
    expect(fullFrame).toContain('\x1b[2J') // first frame clears and paints everything
    // biome-ignore lint/suspicious/noControlCharactersInRegex: counts cursor-addressing escapes
    const addressed = (text: string) => text.match(/\x1b\[\d+;1H/g)?.length ?? 0
    expect(addressed(fullFrame)).toBe(0)

    stdout.clear()
    fake.stdin.emit('keypress', '', { name: 'down' })
    await drawn()
    const diff = stdout.output()
    // Two package rows swap highlight and the status line changes; nothing else.
    expect(addressed(diff)).toBeGreaterThan(0)
    expect(addressed(diff)).toBeLessThanOrEqual(3)
    expect(diff).not.toContain('\x1b[2J')
    expect(diff.length).toBeLessThan(fullFrame.length / 2)

    stdout.clear()
    fake.stdin.emit('keypress', '', { name: 'up' })
    fake.stdin.emit('keypress', '', { name: 'up' }) // wraps to the bottom: scroll unchanged, rows differ
    await drawn()
    expect(addressed(stdout.output())).toBeGreaterThan(0)

    // A resize repaints everything.
    stdout.clear()
    process.emit('SIGWINCH')
    expect(stdout.output()).toContain('\x1b[2J')
    expect(addressed(stdout.output())).toBe(0)

    fake.stdin.emit('keypress', ' ', { name: 'space' })
    fake.stdin.emit('keypress', '', { name: 'return' })
    await promise
  })

  it('sends each frame as one write the terminal shows at once', async () => {
    const { promise } = startSession([makeSelectionState({ name: 'a' })])
    const [, , first, ...rest] = stdout.writes // after claiming and clearing the screen
    expect(rest).toEqual([])
    const frame = (text: string) =>
      text.startsWith('\x1b[?2026h\x1b[?7l') && text.endsWith('\x1b[?7h\x1b[?2026l')
    expect(frame(first)).toBe(true)

    for (const name of ['i', 'i', '!', '!', '?', '?', 't', 'escape', 'right']) {
      stdout.clear()
      fake.stdin.emit('keypress', name, { name })
      await vi.waitFor(() => expect(stdout.writes.length).toBeGreaterThan(0))
      expect(stdout.writes.filter((text) => !frame(text))).toEqual([])
    }

    // Nothing changed, nothing sent.
    stdout.clear()
    process.emit('SIGWINCH')
    fake.stdin.emit('keypress', '', { name: 'home' })
    await drawn()
    expect(stdout.writes.length).toBeLessThanOrEqual(1)

    fake.stdin.emit('keypress', '', { name: 'return' })
    await promise
  })

  it('shows after every key exactly what a full redraw would show', async () => {
    const [columns, rows] = [90, 24]
    stdout.restore()
    stdout = captureStdout({ columns, rows, isTTY: true })
    const states = Array.from({ length: 30 }, (_, i) => makeSelectionState({ name: `pkg-${i}` }))
    const { promise } = startSession(states)
    let sent = stdout.output()
    const arrows = ['down', 'down', 'up']
    const keys = [
      ...['down', 'right', 'i', ...arrows, 'tab', 'i'],
      ...['!', ...arrows, '!', '?', ...arrows, '?', 't', ...arrows, 'escape', 'pagedown', 'end'],
    ]
    for (const name of keys) {
      stdout.clear()
      fake.stdin.emit('keypress', name, { name })
      await new Promise((resolve) => setTimeout(resolve, 20))
      const shown = await screenOf(sent + stdout.output(), columns, rows)

      stdout.clear()
      process.emit('SIGWINCH')
      // On a blank screen: a full redraw relies on nothing that was there before.
      sent = stdout.output()
      expect(shown, `after ${name}`).toEqual(await screenOf(sent, columns, rows))
      expect(shown.scrolledLines, `after ${name}`).toBe(0)
    }
    fake.stdin.emit('keypress', '', { name: 'return' })
    await promise
  })

  it('does not let a line that turns out wider than measured disturb the others', async () => {
    const [columns, rows] = [60, 20]
    stdout.restore()
    stdout = captureStdout({ columns, rows, isTTY: true })
    const description = '👩‍👩‍👧‍👦 '.repeat(40)
    const { promise } = startSession([makeSelectionState({ name: 'emoji', description })])
    fake.stdin.emit('keypress', 'i', { name: 'i' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const { text, scrolledLines } = await screenOf(stdout.output(), columns, rows)
    expect(scrolledLines).toBe(0)
    expect(text[0]).toBe('  inup')
    expect(text.filter((line) => line.startsWith('│') !== line.endsWith('│'))).toEqual([])
    fake.stdin.emit('keypress', 'i', { name: 'i' })
    fake.stdin.emit('keypress', 'q', { name: 'q' })
    await promise
  })

  it.each([
    [40, 12],
    [20, 8],
    [4, 3],
    [1, 1],
  ])('draws every view inside a %ix%i terminal', async (columns, rows) => {
    stdout.restore()
    stdout = captureStdout({ columns, rows, isTTY: true })
    const states = Array.from({ length: 30 }, (_, i) => makeSelectionState({ name: `pkg-${i}` }))
    const { promise } = startSession(states)
    let sent = stdout.output()
    for (const name of [
      'end',
      'i',
      'down',
      'i',
      '!',
      'down',
      '!',
      '?',
      'down',
      '?',
      't',
      'escape',
    ]) {
      stdout.clear()
      fake.stdin.emit('keypress', name, { name })
      await new Promise((resolve) => setTimeout(resolve, 20))
      sent += stdout.output()
      expect((await screenOf(sent, columns, rows)).scrolledLines, `after ${name}`).toBe(0)
    }
    if (rows >= 8) expect((await screenOf(sent, columns, rows)).text.join('\n')).toContain('pkg-29')
    fake.stdin.emit('keypress', 'q', { name: 'q' })
    await promise
  })

  it('rejects the session and restores the terminal when a keyboard frame throws', async () => {
    const { promise } = startSession([makeSelectionState()])
    const boom = vi.spyOn(UIRenderer.prototype, 'renderInterface').mockImplementation(() => {
      throw new Error('renderer exploded on keypress')
    })
    try {
      stdout.clear()
      fake.stdin.emit('keypress', '', { name: 'down' })
      await expect(promise).rejects.toThrow('renderer exploded on keypress')
      expect(stdout.output()).toContain('\x1b[?1049l')
      expect(fake.stdin.listenerCount('keypress')).toBe(0)
    } finally {
      boom.mockRestore()
    }
  })

  it('rejects the session and restores the terminal when handling a key throws', async () => {
    const { promise, vulnerabilityAuditController } = startSession([makeSelectionState()])
    vulnerabilityAuditController.getProgress.mockImplementation(() => {
      throw new Error('audit exploded on keypress')
    })
    stdout.clear()

    fake.stdin.emit('keypress', 'v', { name: 'v' })

    await expect(promise).rejects.toThrow('audit exploded on keypress')
    expect(stdout.output()).toContain('\x1b[?1049l')
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
  })

  it('rejects the session and restores the terminal when a background frame throws', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const renderer = new UIRenderer()
    let refresh!: () => void
    const { promise } = startSession([makeSelectionState()], {
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    vi.spyOn(renderer, 'renderInterface')
    const original = UIRenderer.prototype.renderInterface
    const boom = vi.spyOn(UIRenderer.prototype, 'renderInterface').mockImplementation(function (
      this: UIRenderer,
      ...args
    ) {
      // Keyboard frames still render; only the coalesced background frame fails.
      if (failNext) throw new Error('renderer exploded')
      return original.apply(this, args)
    })
    let failNext = false
    try {
      fake.stdin.emit('keypress', '', { name: 'down' })
      await drawn()
      failNext = true
      stdout.clear()
      refresh()
      const rejection = expect(promise).rejects.toThrow('renderer exploded')
      vi.advanceTimersByTime(16)
      await rejection
      expect(stdout.output()).toContain('\x1b[?1049l') // alternate screen released
      expect(fake.stdin.listenerCount('keypress')).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      // The failed session is inert afterwards.
      refresh()
      vi.advanceTimersByTime(16)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      boom.mockRestore()
    }
  })

  it('cancels a scheduled frame if terminal setup fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const start = vi.spyOn(TerminalInput, 'startKeypressSession').mockImplementation(() => {
      throw new Error('raw mode unavailable')
    })
    try {
      const { promise } = startSession([], { attachRefresh: (refresh) => refresh() })
      await expect(promise).rejects.toThrow('needs an interactive terminal')
      expect(vi.getTimerCount()).toBe(0)
      stdout.clear()
      vi.advanceTimersByTime(16)
      expect(stdout.output()).toBe('')
    } finally {
      start.mockRestore()
    }
  })
})

describe('m and l while packages load', () => {
  const press = (name: string) => fake.stdin.emit('keypress', name, { name })
  const enter = () => fake.stdin.emit('keypress', '', { name: 'return' })
  const chosen = (rows: PackageSelectionState[]) =>
    Object.fromEntries(rows.map((state) => [state.name, state.selectedOption]))

  /** A picker over `states` that is still loading; `arrive` brings more rows and draws them. */
  function openWhileLoading(
    states: PackageSelectionState[],
    options?: VulnerabilityDisplayOptions
  ) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const progress: PackageLoadProgress = {
      ...({ phase: 'resolving', resolved: 1, total: 9, failed: 0, isLoading: true } as const),
    }
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    let refresh = () => {}
    const attachRefresh = (fn: () => void) => {
      refresh = fn
    }
    const extras = { renderer, attachRefresh, loadingProgress: progress, options }
    const session = startSession(states, extras)
    const draw = () => {
      refresh()
      vi.advanceTimersByTime(16)
    }
    const arrive = (...names: string[]) => {
      session.selection.insert(names.map((name) => makeSelectionState({ name })))
      draw()
    }
    const shown = () => stripAnsi([render.mock.results.at(-1)?.value].flat().join('\n'))
    return { ...session, progress, render, draw, arrive, shown }
  }

  const found = { count: 1, highestSeverity: 'high' as const, advisories: [] }
  /** Part of the answer is in, so `v` works, and more is to come. */
  const audit = () => ({ total: 2, completed: 0, isRunning: true, hasData: true })

  it('selects the rows that come later as well, and counts them as they arrive', async () => {
    const { promise, arrive, render } = openWhileLoading([makeSelectionState({ name: 'b' })])
    press('m')
    await drawn()
    expect(lastFrame(render).options).toMatchObject({ selectedCount: 1, bulkKey: 'm' })
    arrive('a', 'c')
    expect(lastFrame(render).options).toMatchObject({ selectedCount: 3, bulkKey: 'm' })
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'range', b: 'range', c: 'range' })
  })

  it('works before the first row is there', async () => {
    const { promise, arrive } = openWhileLoading([])
    press('l')
    await drawn()
    arrive('a')
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'latest' })
  })

  it('has rows selected that arrived after the last frame, when Enter comes', async () => {
    const { promise, selection } = openWhileLoading([makeSelectionState({ name: 'a' })])
    press('m')
    await drawn()
    selection.insert([makeSelectionState({ name: 'b' })])
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'range', b: 'range' })
  })

  it('stops with u, and leaves alone what somebody changed by hand', async () => {
    const { promise, arrive, render } = openWhileLoading([makeSelectionState({ name: 'a' })])
    press('m')
    press('space')
    await drawn()
    arrive('b')
    press('u')
    await drawn()
    expect(lastFrame(render).options).toMatchObject({ selectedCount: 0, bulkKey: null })
    arrive('c')
    press('down')
    press('l')
    press('space')
    await drawn()
    arrive('d')
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'latest', b: 'none', c: 'latest', d: 'latest' })
  })

  it('goes on in the next session, for rows that arrived while the question was open', async () => {
    const { promise, selection, progress } = openWhileLoading([makeSelectionState({ name: 'a' })])
    press('m')
    enter()
    await promise
    selection.insert([makeSelectionState({ name: 'b' })])
    progress.isLoading = false

    const controllers = makeControllers()
    const again = runInteractiveSession(
      selection,
      npmInfo,
      new UIRenderer(),
      controllers.packageInfoModalController as unknown as PackageInfoModalController,
      controllers.vulnerabilityAuditController as unknown as VulnerabilityAuditController,
      displayOptions,
      undefined,
      progress
    )
    expect(selection.bulkSelection.active).toBeNull()
    enter()
    await drawn()
    expect(chosen(await again)).toEqual({ a: 'range', b: 'range' })
  })

  it('ends when everything has loaded and is audited, not before', async () => {
    const { promise, progress, draw, render, selection, vulnerabilityAuditController } =
      openWhileLoading([makeSelectionState({ name: 'a' }), makeSelectionState({ name: 'b' })])
    const audit = { total: 2, completed: 0, isRunning: true, hasData: true }
    vulnerabilityAuditController.getProgress.mockReturnValue(audit)
    press('v')
    press('m')
    await drawn()
    expect(lastFrame(render).options?.selectedCount).toBe(0)

    const find = (row: number) => {
      const vulnerability = { count: 1, highestSeverity: 'high' as const, advisories: [] }
      selection.items[row].vulnerability = vulnerability
    }
    progress.isLoading = false
    find(0)
    draw()
    expect(lastFrame(render).options?.selectedCount).toBe(1)

    audit.isRunning = false
    draw()
    find(1)
    draw()
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'range', b: 'none' })
  })

  it('says so as long as the key works, also when only the audit is still out', async () => {
    const { promise, progress, draw, render, shown, selection, vulnerabilityAuditController } =
      openWhileLoading([makeSelectionState({ name: 'a' })])
    const running = audit()
    vulnerabilityAuditController.getProgress.mockReturnValue(running)
    press('v')
    press('m')
    await drawn()
    progress.isLoading = false
    draw()
    expect(shown()).toContain(
      'Auditing packages... (0/2 checked) — m also applies to new rows, u stops it'
    )

    selection.items[0].vulnerability = found
    draw()
    expect(lastFrame(render).options).toMatchObject({ selectedCount: 1, bulkKey: 'm' })

    running.isRunning = false
    draw()
    expect(shown()).not.toContain('Auditing packages')
    expect(shown()).not.toContain('applies to new rows')
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ a: 'range' })
  })

  it('takes the line away with u, though the audit goes on', async () => {
    const { promise, progress, draw, shown, vulnerabilityAuditController } = openWhileLoading([
      makeSelectionState({ name: 'a' }),
    ])
    vulnerabilityAuditController.getProgress.mockReturnValue(audit())
    press('v')
    press('m')
    await drawn()
    progress.isLoading = false
    draw()
    press('u')
    await drawn()
    expect(shown()).not.toContain('Auditing packages')
    press('q')
    await promise
  })

  it('ends with loading when "vulnerable only" was off, the audit running or not', async () => {
    const { promise, progress, draw, render, shown, vulnerabilityAuditController } =
      openWhileLoading([makeSelectionState({ name: 'a' })])
    vulnerabilityAuditController.getProgress.mockReturnValue(audit())
    press('m')
    await drawn()
    progress.isLoading = false
    draw()
    expect(lastFrame(render).options?.bulkKey).toBeNull()
    expect(shown()).not.toContain('applies to new rows')
    enter()
    await promise
  })

  it('counts as vulnerable what the config shows as such, optional dependencies too', async () => {
    const options = { ...displayOptions, showOptionalDependencyVulnerabilities: true }
    const { promise, draw, selection, vulnerabilityAuditController } = openWhileLoading([], options)
    vulnerabilityAuditController.getProgress.mockReturnValue(audit())
    press('v')
    press('m')
    await drawn()
    const late = { name: 'opt', type: 'optionalDependencies' as const, vulnerability: found }
    selection.insert([makeSelectionState(late)])
    draw()
    enter()
    await drawn()
    expect(chosen(await promise)).toEqual({ opt: 'range' })
  })
})

describe('closing once the scan finds nothing to upgrade', () => {
  // A package the cooldown emptied out: listed so `c` can show it, nothing to select.
  const hold = { version: '1.0.1', publishedAt: '', ageMinutes: 5, eligibleInMinutes: 5 }
  const heldRow = (name: string, over: Partial<PackageSelectionState> = {}) =>
    makeSelectionState({
      name,
      heldOnly: true,
      heldByCooldown: { ...hold, count: 1 },
      rangeVersion: '1.0.0',
      latestVersion: '1.0.0',
      hasRangeUpdate: false,
      hasMajorUpdate: false,
      ...over,
    })
  // Nothing newer exists; the installed version is fresh itself. Only a vulnerability lists it.
  const freshRow = (name: string) =>
    heldRow(name, { heldByCooldown: undefined, installedInCooldown: hold })

  // Keys are emitted directly: sendKeys waits on setTimeout, which these tests fake.
  const namedKeys: Record<string, string> = { '\r': 'return', '\x1b': 'escape', '\x1b[B': 'down' }
  const press = (str: string) =>
    fake.stdin.emit('keypress', str, {
      name: namedKeys[str] ?? (/^[a-z]$/.test(str) ? str : undefined),
      sequence: str,
    })

  /** A session still loading over `states`, driven the way the runner drives it. */
  function startLoading(states: PackageSelectionState[]) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const progress: PackageLoadProgress = {
      phase: 'resolving',
      resolved: 0,
      total: 3,
      failed: 0,
      isLoading: true,
    }
    let refresh!: () => void
    let settled = false
    const session = startSession(states, {
      loadingProgress: progress,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    session.promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )
    const tick = async () => {
      // What keys made due comes first, as it does between a read and anything else.
      await drawn()
      refresh()
      vi.advanceTimersByTime(16)
      await Promise.resolve()
    }
    const finishLoading = async () => {
      Object.assign(progress, { phase: 'done', resolved: 3, isLoading: false })
      await tick()
    }
    return { ...session, tick, finishLoading, isSettled: () => settled }
  }

  it('stays open while loading, then closes by itself and restores the terminal', async () => {
    const { promise, tick, finishLoading, isSettled } = startLoading([])
    press('\x1b[B')
    await tick()
    expect(isSettled()).toBe(false)

    stdout.clear()
    await finishLoading()
    expect(await promise).toEqual([])
    // No empty "Showing all 0 packages · Enter Confirm" frame left waiting for q.
    expect(stripAnsi(stdout.output())).not.toContain('Showing all')
    expect(stdout.output()).toContain('\x1b[?1049l') // alternate screen released
    expect(stdout.output()).toContain('\x1b[?25h') // cursor shown again
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
    expect(fake.stdin.setRawMode).toHaveBeenLastCalledWith(false)
    expect(configManager.setFilters).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes when the only rows are cooldown-held ones the user is not looking at', async () => {
    const { promise, finishLoading } = startLoading([heldRow('held-a'), heldRow('held-b')])
    await finishLoading()
    const result = await promise
    expect(result.map((state) => state.selectedOption)).toEqual(['none', 'none'])
  })

  const advisory = {
    count: 1,
    highestSeverity: 'critical' as const,
    advisories: [{ id: 1, title: 'Hole', severity: 'critical' as const, url: 'https://a.example' }],
  }
  const auditing = { total: 2, completed: 0, failed: 0, isRunning: true, hasData: false }
  const audited = { ...auditing, completed: 2, isRunning: false, hasData: true }

  it('waits for the audit of the held rows, then closes when it finds nothing', async () => {
    const { promise, tick, finishLoading, isSettled, vulnerabilityAuditController } = startLoading([
      heldRow('held-a'),
    ])
    vulnerabilityAuditController.getProgress.mockReturnValue(auditing)
    await finishLoading()
    expect(isSettled()).toBe(false)

    vulnerabilityAuditController.getProgress.mockReturnValue(audited)
    await tick()
    expect(await promise).toHaveLength(1)
  })

  it('lists a held row once the audit finds a vulnerability, and stays open for it', async () => {
    const states = [heldRow('held-a'), heldRow('held-b')]
    const { promise, tick, finishLoading, isSettled, vulnerabilityAuditController } =
      startLoading(states)
    vulnerabilityAuditController.getProgress.mockReturnValue(auditing)
    await finishLoading()
    expect(stripAnsi(stdout.output())).not.toContain('held-b')

    states[1].vulnerability = advisory
    vulnerabilityAuditController.getProgress.mockReturnValue(audited)
    await tick()
    expect(isSettled()).toBe(false)
    expect(stripAnsi(stdout.output())).toMatch(/held-b -* \[CRIT\]/)
    expect(stripAnsi(stdout.output())).not.toContain('held-a')

    press('q')
    await promise
  })

  it('lists a fresh installed version only for a vulnerability, and counts it nowhere else', async () => {
    const render = vi.spyOn(UIRenderer.prototype, 'renderInterface')
    const states = [freshRow('fresh-a'), freshRow('fresh-b'), makeSelectionState({ name: 'm-pkg' })]
    const { promise, tick, finishLoading } = startLoading(states)
    await finishLoading()
    press('c')
    await drawn()
    expect(lastFrame(render).states.map(({ name }) => name)).toEqual(['m-pkg'])
    // More rows than are listed would read as a filter that is on.
    expect(stripAnsi(stdout.output())).toContain('Showing all 1 packages')
    expect(stripAnsi(stdout.output())).not.toContain('matches')

    states[1].vulnerability = advisory
    await tick()
    expect(lastFrame(render).states.map(({ name }) => name)).toEqual(['fresh-b', 'm-pkg'])
    // It is not held, so it must not be taken off the number of held packages.
    expect(lastFrame(render).options?.cooldownHeldListed).toBe(0)
    expect(stripAnsi(stdout.output())).toContain('Showing all 2 packages')

    press('q')
    await promise
    render.mockRestore()
  })

  it('closes over fresh installed versions without a vulnerability, with c on too', async () => {
    const { promise, finishLoading } = startLoading([freshRow('fresh-a')])
    press('c')
    await finishLoading()
    expect(await promise).toHaveLength(1)
  })

  it('keeps the cursor on its package when the audit lists a held row above it', async () => {
    const render = vi.spyOn(UIRenderer.prototype, 'renderInterface')
    const states = [
      heldRow('a-held'),
      heldRow('a-held'),
      heldRow('b-held'),
      makeSelectionState({ name: 'm-pkg' }),
      makeSelectionState({ name: 'n-pkg' }),
    ]
    const { promise, tick, finishLoading } = startLoading(states)
    await finishLoading()
    press('\x1b[B')
    await drawn()
    const focused = () => {
      const frame = lastFrame(render)
      return frame.states[frame.row].name
    }
    expect(focused()).toBe('n-pkg')
    expect(lastFrame(render).options?.cooldownHeldListed).toBe(0)

    states[0].vulnerability = advisory
    states[2].vulnerability = advisory
    await tick()
    expect(lastFrame(render).states).toHaveLength(4)
    expect(focused()).toBe('n-pkg')
    // The other a-held row is still not listed, so the header has to go on counting a-held.
    expect(lastFrame(render).options?.cooldownHeldListed).toBe(1)

    press('q')
    await promise
    render.mockRestore()
  })

  it('stays open while held rows are on show with c, and closes once they are hidden', async () => {
    const { promise, finishLoading, isSettled } = startLoading([heldRow('held-a')])
    press('c')
    await finishLoading()
    expect(isSettled()).toBe(false)
    expect(stripAnsi(stdout.output())).toContain('held-a')

    press('c')
    await drawn()
    expect(await promise).toHaveLength(1)
  })

  it('stays open when a filter or search only hides rows that can be upgraded', async () => {
    const { promise, finishLoading, isSettled } = startLoading([
      makeSelectionState({ name: 'dev-tool', type: 'devDependencies' }),
    ])
    press('d') // hide devDependencies: the list is empty, but not for lack of upgrades
    press('/')
    press('z')
    press('\r') // apply a search that matches nothing
    await finishLoading()
    expect(isSettled()).toBe(false)

    press('q')
    await promise
  })

  it.each([
    ['help overlay', '?', '?'],
    ['performance panel', '!', '!'],
    ['theme picker', 't', 't'],
    // `/` is text while searching; Enter applies and Esc clears.
    ['search box (Enter)', '/', '\r'],
    ['search box (Esc)', '/', '\x1b'],
  ])('leaves an open %s to the user, then closes once it is dismissed', async (_, open, close) => {
    const { promise, finishLoading, isSettled } = startLoading([])
    press(open)
    await finishLoading()
    expect(isSettled()).toBe(false)

    press(close)
    await drawn()
    expect(await promise).toEqual([])
    expect(fake.stdin.listenerCount('keypress')).toBe(0)
  })
})

describe('keys that arrive together', () => {
  // As a terminal sends them: one write is one read, however many keys are in it.
  const BYTES: Record<string, string> = {
    up: '\x1b[A',
    down: '\x1b[B',
    right: '\x1b[C',
    left: '\x1b[D',
    home: '\x1b[H',
    end: '\x1b[F',
    pageup: '\x1b[5~',
    pagedown: '\x1b[6~',
    tab: '\t',
    space: ' ',
    enter: '\r',
    backspace: '\x7f',
    'ctrl-c': '\x03',
    'ctrl-z': '\x1a',
  }
  const bytesOf = (keys: string[]) => keys.map((key) => BYTES[key] ?? key).join('')
  const send = (...keys: string[]) => fake.stdin.write(bytesOf(keys))
  /** Everything that was read has been handled, and what it made due is drawn. */
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
  const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 30))

  const BEGIN_FRAME = '\x1b[?2026h'
  const LEAVE_SCREEN = '\x1b[?1049l'
  const framesOf = (writes: string[]) => writes.filter((text) => text.startsWith(BEGIN_FRAME))
  const frames = () => framesOf(stdout.writes).length

  const numbered = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      makeSelectionState({ name: `pkg-${String(i).padStart(3, '0')}` })
    )

  const sized = (columns: number, rows: number) => {
    stdout.restore()
    stdout = captureStdout({ columns, rows, isTTY: true })
  }

  /** A session that the test ends itself, whatever box is open. */
  function open(states: PackageSelectionState[], extras: Parameters<typeof startSession>[1] = {}) {
    let handle!: InteractiveSessionHandle
    const session = startSession(states, {
      ...extras,
      onSessionReady: (ready) => {
        if (ready) handle = ready
      },
    })
    let ended = false
    session.promise.then(
      () => {
        ended = true
      },
      () => {
        ended = true
      }
    )
    const close = async () => {
      if (ended) return
      handle.abort(new Error('done'))
      await session.promise.catch(() => {})
    }
    return { ...session, handle, close, hasEnded: () => ended }
  }

  it('draws one frame for them, with the cursor where all of them put it', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const { close } = open(numbered(88), { renderer })
    stdout.clear()
    render.mockClear()

    send(...Array(60).fill('down'))
    await turn()

    expect(frames()).toBe(1)
    expect(render).toHaveBeenCalledTimes(1)
    expect(lastFrame(render).row).toBe(60)
    await close()
  })

  it('draws a single key before anything else gets a turn', async () => {
    const { close } = open(numbered(3))
    stdout.clear()
    let drawnBefore: number | undefined
    // Queued before the key: whatever else waits for the event loop.
    setImmediate(() => {
      drawnBefore = frames()
    })

    fake.stdin.emit('keypress', '', { name: 'down' })
    await turn()

    expect(drawnBefore).toBe(1)
    await close()
  })

  it.each([
    ['selects what arrows and space name', [['down', 'space', 'down', 'space']]],
    ['pages, jumps and selects', [['end', 'pageup', 'space', 'home', 'pagedown', 'right']]],
    ['selects in bulk, then by hand', [['m', 'down', 'space', 'l', 'down', 'left']]],
    ['filters by kind', [['d', 'p', 'o', 'down', 'd', 'space']]],
    ['searches as fast as it is typed', [['/', 'p', 'k', 'g', '-', '0', '1', 'down', 'space']]],
    ['searches, applies and moves on', [['/', '0', '3', 'enter', 'down', 'space']]],
    ['opens the help and scrolls it', [['?', 'down', 'down', 'down']]],
    ['scrolls the help to its end and back', [['?', ...Array(40).fill('down'), 'up', 'up']]],
    ['closes the help and moves on', [['?', 'down', '?', 'down', 'space']]],
    ['opens the performance box and scrolls it', [['!', 'down', 'down', 'up', 'down']]],
    ['previews and takes a theme', [['t', 'down', 'down', 'enter', 'down']]],
    ['opens the details and closes them again', [['down', 'i', 'down', 'i', 'down', 'space']]],
    [
      'switches tabs in the details and scrolls',
      [
        ['down', 'i'],
        ['tab', 'down', 'down', 'down'],
      ],
    ],
    ['scrolls the details, then changes the tab', [['i'], ['down', 'down', 'tab', 'down', 'tab']]],
  ])('%s as when they are pressed one by one', async (_name, reads) => {
    const [columns, rows] = [90, 14]
    sized(columns, rows)
    const snapshot = getPerformanceTracker().snapshot()
    vi.spyOn(getPerformanceTracker(), 'snapshot').mockReturnValue(snapshot)

    const play = async (together: boolean) => {
      stdout.clear()
      const states = numbered(40)
      states[1].description = 'a long description that wraps and wraps again. '.repeat(30)
      const { close } = open(states)
      for (const keys of reads) {
        for (const key of together ? [keys] : keys.map((one) => [one])) {
          send(...[key].flat())
          await turn()
        }
        await wait()
      }
      const screen = await screenOf(stdout.output(), columns, rows)
      await close()
      return { screen, selected: states.map((state) => state.selectedOption) }
    }

    const oneByOne = await play(false)
    const together = await play(true)
    expect(together.selected).toEqual(oneByOne.selected)
    expect(together.screen.text).toEqual(oneByOne.screen.text)
    expect(together.screen.backgrounds).toEqual(oneByOne.screen.backgrounds)
  })

  // The same for keys in any order: seeded, so a failure shows up again.
  it('ends on the same screen and selection for keys in any order and number at a time', async () => {
    const [columns, rows] = [90, 14]
    sized(columns, rows)
    const snapshot = getPerformanceTracker().snapshot()
    vi.spyOn(getPerformanceTracker(), 'snapshot').mockReturnValue(snapshot)
    const keys = [
      ...['down', 'down', 'down', 'down', 'up', 'up', 'space', 'space', 'right', 'left', 'enter'],
      ...['pagedown', 'pageup', 'end', 'home', 'm', 'l', 'u', 'd', 'p', 'o', 'tab', 'backspace'],
      ...['?', '?', '!', '!', 't', 't', 'i', 'i', '/', 'p', 'k', '0', '1'],
    ]
    for (let seed = 1; seed <= 60; seed++) {
      let random = seed
      const below = (limit: number) => {
        random = (random * 48271) % 2147483647
        return random % limit
      }
      const reads = Array.from({ length: 6 }, () =>
        Array.from({ length: 1 + below(8) }, () => keys[below(keys.length)])
      )
      const play = async (together: boolean) => {
        stdout.clear()
        const states = numbered(20)
        const session = open(states)
        // The details stay as they are while loading: what an answer changes depends on when.
        session.packageInfoModalController.hydrate.mockReturnValue(new Promise(() => {}))
        for (const read of reads) {
          for (const some of together ? [read] : read.map((one) => [one])) {
            // What is typed after Enter waits for whoever reads next.
            if (session.hasEnded()) break
            send(...some)
            await turn()
          }
        }
        const screen = await screenOf(stdout.output(), columns, rows)
        await session.close()
        return { screen: screen.text, selected: states.map((state) => state.selectedOption) }
      }
      expect(await play(true), `seed ${seed}: ${JSON.stringify(reads)}`).toEqual(await play(false))
    }
  }, 60_000)

  it('scrolls a box by what arrived for it, also before its frame is due', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    sized(90, 14)
    const renderer = new UIRenderer()
    const box = vi.spyOn(renderer, 'renderPackageInfoModal')
    const notes = Array.from({ length: 60 }, (_, i) => `- change number ${i}`).join('\n')
    const state = makeSelectionState({
      releaseNotesVersions: ['9.9.9'],
      releaseNotesLoaded: new Map([['9.9.9', notes]]),
      releaseNotesViewIndex: 0,
    })
    const session = open([state], { renderer })
    let answer!: (update: null) => void
    session.packageInfoModalController.hydrate.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    fake.stdin.emit('keypress', 'i', { name: 'i' })
    await drawn()

    // The answer for the details is in, its frame not yet drawn.
    answer(null)
    await drawn()
    expect(vi.getTimerCount()).toBe(1)
    fake.stdin.emit('keypress', '', { name: 'down' })
    await drawn()

    expect(box.mock.lastCall![3]).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
    await session.close()
  })

  it('keeps the cursor where the keys put it when rows arrive before the frame', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    let refresh!: () => void
    const { selection, close } = open(numbered(5), {
      renderer,
      attachRefresh: (fn) => {
        refresh = fn
      },
    })

    fake.stdin.emit('keypress', '', { name: 'down' })
    fake.stdin.emit('keypress', '', { name: 'down' })
    selection.insert([makeSelectionState({ name: 'aaa' })])
    refresh()
    await turn()

    const { states, row } = lastFrame(render)
    expect(states[row].name).toBe('pkg-002')
    await close()
  })

  it('draws one frame for keys and what the background found meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let refresh!: () => void
    const { close } = open(numbered(5), {
      attachRefresh: (fn) => {
        refresh = fn
      },
    })
    stdout.clear()

    fake.stdin.emit('keypress', '', { name: 'down' })
    refresh()
    expect(vi.getTimerCount()).toBe(0)
    await turn()
    vi.advanceTimersByTime(16)

    expect(frames()).toBe(1)
    await close()
  })

  it.each([
    ['q', ['down', 'down', 'q']],
    ['Enter', ['down', 'space', 'enter']],
    ['Ctrl-C', ['down', 'down', 'ctrl-c']],
  ])('draws the keys before %s, then leaves the screen and draws nothing more', async (_, keys) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const { promise } = startSession(numbered(5), { renderer })
    stdout.clear()
    render.mockClear()

    send(...keys)
    await turn()
    await promise

    expect(frames()).toBe(1)
    const left = stdout.writes.findIndex((text) => text.includes(LEAVE_SCREEN))
    expect(framesOf(stdout.writes.slice(left))).toEqual([])
    expect(lastFrame(render).row).toBeGreaterThan(0)
    expect(exit.mock.calls).toEqual(keys.includes('ctrl-c') ? [[130]] : [])
  })

  it('draws nothing after the session was aborted with a frame due', async () => {
    const { handle, promise } = open(numbered(3))
    stdout.clear()

    fake.stdin.emit('keypress', '', { name: 'down' })
    handle.abort(new Error('scan failed'))
    await expect(promise).rejects.toThrow('scan failed')
    await turn()

    expect(frames()).toBe(0)
  })

  it('draws a resize at once, with the keys before it', async () => {
    const renderer = new UIRenderer()
    const render = vi.spyOn(renderer, 'renderInterface')
    const { close } = open(numbered(40), { renderer })
    stdout.clear()

    fake.stdin.emit('keypress', '', { name: 'down' })
    Object.defineProperty(process.stdout, 'rows', { configurable: true, value: 20 })
    process.emit('SIGWINCH')
    expect(frames()).toBe(1)
    expect(lastFrame(render).row).toBe(1)
    await turn()
    expect(frames()).toBe(1)
    await close()
  })

  it.skipIf(process.platform === 'win32')(
    'draws the keys before Ctrl-Z suspends, not after',
    async () => {
      let drawn: number | undefined
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        drawn = frames()
        return true
      })
      const { close } = open(numbered(3))
      stdout.clear()

      send('down', 'ctrl-z')
      await turn()

      expect(kill).toHaveBeenCalledWith(process.pid, 'SIGTSTP')
      expect(drawn).toBe(1)
      expect(frames()).toBe(1)
      // What readline waits for to take the terminal again.
      process.emit('SIGCONT')
      await close()
    }
  )
})

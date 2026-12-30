import type { Key } from 'node:readline'
import chalk from 'chalk'
import { configManager } from '../../../shared/config/user-config'
import {
  ConsoleUtils,
  CursorUtils,
  TerminalInput,
  truncatePlainText,
} from '../../../shared/terminal'
import {
  RAW_BEGIN_FRAME,
  RAW_CLEAR_SCREEN,
  RAW_CLEAR_TO_LINE_END,
  RAW_END_FRAME,
  RAW_EXIT_ALT_SCREEN,
  RAW_HIDE_CURSOR,
  RAW_SHOW_CURSOR,
} from '../../../shared/terminal/cursor'
import type {
  CooldownRenderStatus,
  PackageLoadProgress,
  PackageManagerInfo,
  PackageSelectionState,
  VulnerabilityDisplayOptions,
} from '../../../shared/types'
import { showsVulnerability, type VulnerabilityAuditController } from '../../audit'
import { getPerformanceTracker } from '../../debug'
import type { PackageInfoModalController } from '../controllers'
import { InputHandler } from '../input-handler'
import type { UIRenderer } from '../renderer'
import { renderHelpModal } from '../renderer/help-modal'
import { type PackageListRenderOptions, VersionColumnLayout } from '../renderer/package-list'
import { renderPerformanceModal } from '../renderer/performance-modal'
import { StateManager } from '../state'
import { getTerminalBgColorCode, getTerminalResetCode, inupLogo } from '../themes-colors'
import { dispatchAction } from './action-dispatcher'
import { createFrameScheduler } from './frame-scheduler'
import type { SelectionList } from './selection-list'

/** The logo, the keys, and an empty line under each, above every box. */
const MODAL_HEADER_ROWS = 4

function getTerminalHeight(): number {
  if (process.stdout.isTTY && typeof process.stdout.rows === 'number' && process.stdout.rows > 0) {
    return process.stdout.rows
  }
  return 24
}

/**
 * Display options for a session: the vulnerability toggles, plus the count of packages the
 * release-age cooldown withheld a version from that are absent from the list (the list holds
 * only outdated packages, so those would otherwise leave no trace at all).
 */
export type SessionDisplayOptions = Required<VulnerabilityDisplayOptions> & {
  /** Held by reference so the header tracks the scan instead of freezing at mount time. */
  cooldown?: CooldownRenderStatus
  /** The packages the run is limited to, if any, for the header. */
  onlyPackages?: string[]
}

export interface InteractiveSessionHandle {
  refresh: () => void
  abort: (error: unknown) => void
}

export async function runInteractiveSession(
  selection: SelectionList,
  packageManager: PackageManagerInfo,
  renderer: UIRenderer,
  packageInfoModalController: PackageInfoModalController,
  vulnerabilityAuditController: VulnerabilityAuditController,
  options: SessionDisplayOptions,
  onSessionReady?: (session: InteractiveSessionHandle | undefined) => void,
  loadingProgress?: PackageLoadProgress
): Promise<PackageSelectionState[]> {
  return new Promise((resolve, reject) => {
    const states = selection.items
    const stateManager = new StateManager(
      0,
      getTerminalHeight(),
      configManager.getFilters() ?? undefined
    )
    let isResolved = false
    let ownsAlternateScreen = false
    let inputReady = false
    const columnLayout = new VersionColumnLayout()
    // The package under the cursor, tracked by identity so rows inserted above
    // it while loading move the index, not the focus. Until the user touches
    // the keyboard the cursor stays pinned to the top of the list.
    let focusedState: PackageSelectionState | undefined
    let userInteracted = false
    let reconciledRevision = selection.revision
    const vulnerabilityDisplayOptions: VulnerabilityDisplayOptions = options
    // The last frame written, line by line, so the next one writes only what changed.
    let lastFrame: { lines: string[]; background: string } | null = null

    let infoModalMaxScrollOffset = 0
    let debugModalMaxScrollOffset = 0
    let helpModalMaxScrollOffset = 0

    const claimInteractiveScreen = () => {
      // Claimed exactly once per session; the guard is a safety net in case a
      // future caller re-claims.
      /* v8 ignore start */
      if (ownsAlternateScreen) return
      /* v8 ignore stop */
      ConsoleUtils.clearProgress()
      CursorUtils.enterAlternateScreen()
      CursorUtils.clearScreen()
      ownsAlternateScreen = true
    }

    const releaseInteractiveScreen = () => {
      if (!ownsAlternateScreen) return
      CursorUtils.exitAlternateScreen()
      ownsAlternateScreen = false
    }

    // biome-ignore lint/suspicious/noControlCharactersInRegex: matches ANSI escape sequences by design
    const resetAnsiPattern = /\x1b\[(?:0|49)m/g
    const packageListRenderOptions: PackageListRenderOptions = {
      showPeerDependencyVulnerabilities: options.showPeerDependencyVulnerabilities,
      showOptionalDependencyVulnerabilities: options.showOptionalDependencyVulnerabilities,
      cooldown: options.cooldown,
      onlyPackages: options.onlyPackages,
    }

    const key = (text: string) => chalk.bold.white(text)
    const hint = (text: string) => chalk.gray(text)
    const sep = hint('  ·  ')

    const SHORTCUTS = {
      scroll: key('↑/↓ ') + hint('Scroll'),
      version: key('←/→ ') + hint('Version'),
      switchTab: key('Tab ') + hint('Switch tab'),
      closeInfo: key('I / Esc ') + hint('Close'),
      closeTheme: key('T / Esc ') + hint('Close'),
      closeHelp: key('? / Esc ') + hint('Close'),
      closeDebug: key('! / Esc ') + hint('Close'),
    }

    const buildModalHeaderLines = (shortcutLabel: string): string[] => [
      `  ${inupLogo()}`,
      '',
      `  ${shortcutLabel}`,
      '',
    ]

    const applyBackgroundToLine = (line: string, bgCode: string): string =>
      line.replace(resetAnsiPattern, (match) => `${match}${bgCode}`)

    // One write per frame, between the marks of a synchronized update (mode 2026): a terminal that
    // knows them shows the frame at once, and the others ignore them. Written in pieces, a frame
    // is on screen half cleared or half drawn for a moment, which reads as flicker.
    const writeFrame = (viewport: string[], terminalHeight: number) => {
      const bgCode = getTerminalBgColorCode()
      const frame = Array.from({ length: terminalHeight }, (_, row) =>
        applyBackgroundToLine(viewport[row] ?? '', bgCode)
      )
      const background = bgCode + RAW_CLEAR_TO_LINE_END
      let output = ''
      if (lastFrame?.background === background && lastFrame.lines.length === frame.length) {
        // Address only the lines that changed. Each is cleared before it is written, not after:
        // behind a line as wide as the terminal the cursor still stands on its last column, and
        // clearing from there would erase it.
        for (let row = 0; row < frame.length; row++) {
          if (frame[row] === lastFrame.lines[row]) continue
          output += `\x1b[${row + 1};1H${background}${frame[row]}${getTerminalResetCode()}`
        }
      } else {
        output = `${RAW_HIDE_CURSOR}${bgCode}${RAW_CLEAR_SCREEN}${frame.join(`${getTerminalResetCode()}\n${bgCode}`)}${getTerminalResetCode()}`
      }
      if (output) process.stdout.write(`${RAW_BEGIN_FRAME}${output}${RAW_END_FRAME}`)
      lastFrame = { lines: frame, background }
    }

    const writeModalFrame = (
      shortcutLabel: string,
      modalLines: string[],
      terminalWidth: number,
      terminalHeight: number
    ) => {
      const lines = [...buildModalHeaderLines(shortcutLabel), ...modalLines]
      writeFrame(
        lines.map((line) => truncatePlainText(line, terminalWidth)),
        terminalHeight
      )
    }

    const isVulnerable = (state: PackageSelectionState): boolean =>
      showsVulnerability(state, vulnerabilityDisplayOptions)

    /** Held-only rows that are on the list without `c`, for a known vulnerability. */
    const listedHolds = (): PackageSelectionState[] =>
      states.filter((state) => state.heldOnly && isVulnerable(state))

    /** Rows that `c` lists. The other held-only rows only wait for the audit to find something. */
    const heldRows = (): PackageSelectionState[] =>
      states.filter((state) => state.heldOnly && state.heldByCooldown)

    /** Packages (the header counts names, not rows) that have all their held rows listed. */
    const countListedHolds = (): number => {
      const names = new Set(heldRows().map((state) => state.name))
      for (const state of heldRows()) if (!isVulnerable(state)) names.delete(state.name)
      return names.size
    }

    /** Rows that some filter setting lists. The others are not filtered out, they are no rows yet. */
    const countListable = (): number =>
      states.filter((state) => !state.heldOnly || state.heldByCooldown || isVulnerable(state))
        .length

    // Rows inserted since the last frame, or listed by what the audit found, may sit above the
    // focused package: move the cursor with it before anything reads an index.
    const syncCursorToList = () => {
      // Both only ever grow, so the sum changes with either.
      const revision = selection.revision + listedHolds().length
      if (revision === reconciledRevision) return
      reconciledRevision = revision
      if (!userInteracted || !focusedState) return
      // focusedState came from the last rendered filtered list and inserts are
      // the only change since, so it is still present; shiftRows clamps anyway.
      const filteredStates = stateManager.getFilteredStates(states, vulnerabilityDisplayOptions)
      const index = filteredStates.indexOf(focusedState)
      stateManager.shiftRows(index - stateManager.getUIState().currentRow, filteredStates.length)
    }

    /** The package under the cursor after a key, which the next frame may not have shown yet. */
    const followCursor = () => {
      const filteredStates = stateManager.getFilteredStates(states, vulnerabilityDisplayOptions)
      focusedState = filteredStates[stateManager.getUIState().currentRow]
    }

    /**
     * The remembered `m` or `l` that can still pick a row. Once every package is there, rows only
     * turn up where "vulnerable only" waits for the audit.
     */
    const liveBulkKey = (): 'm' | 'l' | null => {
      if (loadingProgress?.isLoading) return selection.bulkSelection.active
      const { isRunning } = vulnerabilityAuditController.getProgress()
      return isRunning ? selection.bulkSelection.awaitingAudit : null
    }

    // `m` and `l` pressed while packages load count for the rows that came since, too: before
    // anything shows or counts the selection.
    const selectArrivals = () => {
      selection.bulkSelection.apply(states)
      if (!liveBulkKey()) selection.bulkSelection.forget()
    }

    // A scan that finished without one upgradable row leaves nothing to pick, so the session
    // ends itself and the runner prints its "up to date" summary, rather than parking on an
    // empty list until q. Held-only rows don't keep it open (the summary counts them) unless
    // the user is looking at them with `c`, or they have a known vulnerability — so with any of
    // them it waits for the audit. Rows a filter or search merely hides still count,
    // and an open modal or search box is the user's to close: the next list frame ends it.
    const nothingLeftToShow = (): boolean => {
      if (!loadingProgress || loadingProgress.isLoading) return false
      const uiState = stateManager.getUIState()
      if (
        uiState.showThemeModal ||
        uiState.showHelpModal ||
        uiState.showDebugModal ||
        uiState.showInfoModal ||
        uiState.filterMode
      ) {
        return false
      }
      if (states.length === 0) return true
      return (
        states.every((state) => state.heldOnly) &&
        !(stateManager.isCooldownHeldFilterActive() && heldRows().length > 0) &&
        !vulnerabilityAuditController.getProgress().isRunning &&
        listedHolds().length === 0
      )
    }

    const renderInterface = () => {
      if (nothingLeftToShow()) {
        // Only after a look at the keys: what was typed meanwhile, Ctrl-C above all, would be
        // dropped with the session.
        void TerminalInput.afterPendingKeys().then(() => {
          if (!isResolved && nothingLeftToShow()) handleCancel()
        })
        return
      }
      selectArrivals()
      syncCursorToList()
      const uiState = stateManager.getUIState()
      const filteredStates = stateManager.getFilteredStates(states, vulnerabilityDisplayOptions)
      const auditProgress = vulnerabilityAuditController.getProgress()

      const terminalWidth = process.stdout.columns || 80
      const terminalHeight = getTerminalHeight()
      const modalRows = terminalHeight - MODAL_HEADER_ROWS

      if (uiState.forceFullRender) lastFrame = null

      if (uiState.showThemeModal) {
        const themeManager = stateManager.getThemeManager()

        const modalLines = renderer.renderThemeSelectorModal(
          themeManager.getCurrentTheme(),
          themeManager.getPreviewTheme(),
          terminalWidth,
          modalRows
        )

        writeModalFrame(SHORTCUTS.closeTheme, modalLines, terminalWidth, terminalHeight)
      } else if (uiState.showHelpModal) {
        const result = renderHelpModal(terminalWidth, modalRows, uiState.helpModalScrollOffset)
        helpModalMaxScrollOffset = result.maxScrollOffset
        stateManager.clampHelpModalScrollOffset(helpModalMaxScrollOffset)
        const helpHints = [
          result.usesInternalScroll && result.maxScrollOffset > 0 ? SHORTCUTS.scroll : '',
          SHORTCUTS.closeHelp,
        ]
          .filter(Boolean)
          .join(sep)
        writeModalFrame(helpHints, result.lines, terminalWidth, terminalHeight)
      } else if (uiState.showDebugModal) {
        const snapshot = getPerformanceTracker().snapshot()
        const result = renderPerformanceModal(
          snapshot,
          terminalWidth,
          modalRows,
          uiState.debugModalScrollOffset
        )
        debugModalMaxScrollOffset = result.maxScrollOffset
        stateManager.clampDebugModalScrollOffset(debugModalMaxScrollOffset)
        const debugHints = [
          result.usesInternalScroll && result.maxScrollOffset > 0 ? SHORTCUTS.scroll : '',
          SHORTCUTS.closeDebug,
        ]
          .filter(Boolean)
          .join(sep)
        writeModalFrame(debugHints, result.lines, terminalWidth, terminalHeight)
      } else if (
        uiState.showInfoModal &&
        uiState.infoModalRow >= 0 &&
        uiState.infoModalRow < filteredStates.length
      ) {
        const selectedState = filteredStates[uiState.infoModalRow]

        if (uiState.isLoadingModalInfo) {
          const result = renderer.renderPackageInfoLoading(selectedState, terminalWidth, modalRows)
          infoModalMaxScrollOffset = result.maxScrollOffset
          writeModalFrame(SHORTCUTS.closeInfo, result.lines, terminalWidth, terminalHeight)
        } else {
          const activeTab = uiState.infoModalTab
          const result = renderer.renderPackageInfoModal(
            selectedState,
            terminalWidth,
            modalRows,
            uiState.infoModalScrollOffset,
            activeTab
          )
          infoModalMaxScrollOffset = result.maxScrollOffset
          stateManager.clampInfoModalScrollOffset(infoModalMaxScrollOffset)
          const hints = [
            result.usesInternalScroll && result.maxScrollOffset > 0 ? SHORTCUTS.scroll : '',
            activeTab === 'info' ? SHORTCUTS.version : '',
            SHORTCUTS.switchTab,
            SHORTCUTS.closeInfo,
          ]
            .filter(Boolean)
            .join(sep)
          writeModalFrame(hints, result.lines, terminalWidth, terminalHeight)
        }
      } else {
        const activeFilterLabel = stateManager.getActiveFilterLabel()
        const lines = renderer.renderInterface(
          filteredStates,
          uiState.currentRow,
          uiState.scrollOffset,
          uiState.maxVisibleItems,
          activeFilterLabel,
          packageManager,
          uiState.filterMode,
          uiState.filterQuery,
          countListable(),
          terminalWidth,
          loadingProgress,
          auditProgress,
          {
            ...packageListRenderOptions,
            cooldownHeldShown: stateManager.isCooldownHeldFilterActive(),
            cooldownHeldListed: countListedHolds(),
            columnWidths: columnLayout.get(selection.arrivals, terminalWidth),
            selectedCount: states.filter((state) => state.selectedOption !== 'none').length,
            bulkKey: liveBulkKey(),
          },
          uiState.notice
        )

        writeFrame(lines, terminalHeight)
        focusedState = filteredStates[uiState.currentRow]
      }

      stateManager.setInitialRender(false)
    }

    // Everything that draws goes through here. A frame drawn later has no caller to propagate a
    // renderer failure to, so it ends the session the way the synchronous path would.
    const frames = createFrameScheduler(renderInterface, (error) => {
      teardown()
      reject(error)
    })

    // Safety net: restore terminal if the process exits without going through finalizeSelection.
    // Only synchronous writes work in an 'exit' handler, but that's all we need here.
    // Coverage: the body only runs during a real process 'exit' event, which
    // cannot be fired safely inside the test process.
    /* v8 ignore start */
    const emergencyCleanup = () => {
      if (ownsAlternateScreen) {
        process.stdout.write(RAW_EXIT_ALT_SCREEN)
      }
      process.stdout.write(RAW_SHOW_CURSOR)
      if (process.stdin.setRawMode) {
        process.stdin.setRawMode(false)
      }
    }
    /* v8 ignore stop */
    process.on('exit', emergencyCleanup)

    let cleanupInteractiveSession = () => {
      process.stdout.write(getTerminalResetCode())
      CursorUtils.show()
      process.stdin.off('keypress', keypressHandler)
      process.stdin.pause()
      process.off('SIGWINCH', handleResize)
    }

    const teardown = () => {
      isResolved = true
      frames.stop()
      onSessionReady?.(undefined)
      packageInfoModalController.cancel()
      releaseInteractiveScreen()
      cleanupInteractiveSession()
      process.off('exit', emergencyCleanup)
    }

    const finalizeSelection = (selectedStates: PackageSelectionState[]) => {
      // Keys typed right before the one that ends this are still to be shown.
      frames.flush()
      teardown()
      // Remember the view filters for next launch (best-effort, never throws). The terminal is given
      // back first: a Ctrl-C typed during the write is then a signal, not a key that nobody reads.
      configManager.setFilters(stateManager.getFilterSnapshot())
      resolve(selectedStates)
    }

    const handleConfirm = (confirmed: PackageSelectionState[]) => {
      finalizeSelection(confirmed)
    }

    const handleCancel = () => {
      finalizeSelection(states.map((s) => ({ ...s, selectedOption: 'none' })))
    }

    // Every keyboard action asks for a frame here, if it changed the view; async
    // continuations inside the dispatcher go through requestRender.
    const inputHandler = new InputHandler(
      stateManager,
      (action) => {
        syncCursorToList()
        // A box scrolls as far as its last frame found room for.
        const scrolls = action.type.startsWith('scroll_')
        if (scrolls) frames.catchUp()
        const changed = dispatchAction(action, {
          stateManager,
          states,
          bulkSelection: selection.bulkSelection,
          vulnerabilityDisplayOptions,
          packageInfoModalController,
          vulnerabilityAuditController,
          isResolved: () => isResolved,
          requestRender: frames.inBackground,
          handleCancel,
          getInfoModalMaxScrollOffset: () => infoModalMaxScrollOffset,
          getDebugModalMaxScrollOffset: () => debugModalMaxScrollOffset,
          getHelpModalMaxScrollOffset: () => helpModalMaxScrollOffset,
        })
        if (!changed) return
        followCursor()
        frames.afterKeys(scrolls)
      },
      handleConfirm,
      handleCancel
    )

    // A renderer failure on the keyboard path has no caller to propagate to
    // either; end the session the same way the background path does.
    const keypressHandler = (str: string, key: Key) => {
      userInteracted = true
      try {
        selectArrivals()
        inputHandler.handleKeypress(str, key, states)
      } catch (error) {
        teardown()
        reject(error)
      }
    }

    const handleResize = () => {
      inputHandler.handleResize(getTerminalHeight())
      frames.flush()
    }

    // Ctrl-Z stops the process inside readline, so a frame still due would be drawn when it goes on,
    // over whatever the terminal shows by then.
    const drawBeforeSuspend = (_str: string, key?: Key) => {
      if (key?.ctrl && key.name === 'z') frames.flush()
    }

    try {
      claimInteractiveScreen()

      // The one hook every background producer (package arrivals, audit
      // results) refreshes through; revoked again by teardown.
      onSessionReady?.({
        refresh: frames.inBackground,
        abort: (error) => {
          if (isResolved) return
          teardown()
          reject(error)
        },
      })

      const keypressSession = TerminalInput.startKeypressSession(keypressHandler)
      inputReady = true
      process.stdin.prependListener('keypress', drawBeforeSuspend)
      const previousCleanup = cleanupInteractiveSession
      cleanupInteractiveSession = () => {
        process.stdin.off('keypress', drawBeforeSuspend)
        keypressSession.close()
        previousCleanup()
      }

      process.on('SIGWINCH', handleResize)

      // The state manager was constructed with getTerminalHeight() in this same
      // tick, so the height cannot have changed yet; kept as a safety net for a
      // future async gap between construction and startup.
      /* v8 ignore start */
      const currentHeight = getTerminalHeight()
      if (stateManager.updateTerminalHeight(currentHeight)) {
        const initialFiltered = stateManager.getFilteredStates(states, vulnerabilityDisplayOptions)
        stateManager.resetForResize(initialFiltered.length)
      }
      /* v8 ignore stop */

      frames.now()
      vulnerabilityAuditController.enqueueStates(states, frames.inBackground)
    } catch (error) {
      teardown()
      if (inputReady) {
        reject(error)
        return
      }
      // Keys cannot be read. There is no line-based picker to fall back to, and resolving here
      // would read as "nothing selected" and exit 0, so fail the run and say what works instead.
      const reason = error instanceof Error ? error.message : String(error)
      reject(
        new Error(
          `The package picker needs an interactive terminal (${reason}). Use --json or --check for a report instead.`,
          { cause: error }
        )
      )
    }
  })
}

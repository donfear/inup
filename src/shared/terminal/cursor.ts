import { isCI } from './interactive'
import { truncatePlainText } from './text'

export const RAW_EXIT_ALT_SCREEN = '\x1b[?1049l'
export const RAW_SHOW_CURSOR = '\x1b[?25h'
export const RAW_HIDE_CURSOR = '\x1b[?25l'
/** Clears the screen and moves the cursor to the top-left corner. */
export const RAW_CLEAR_SCREEN = '\x1b[2J\x1b[H'
export const RAW_CLEAR_TO_LINE_END = '\x1b[K'
/**
 * Around everything one frame sends. A terminal that supports synchronized updates (2026) shows
 * the frame at once. Line wrap (7) is off meanwhile: a line that a terminal shows wider than it was
 * measured is cut at the edge, instead of pushing every line below it down.
 */
export const RAW_BEGIN_FRAME = '\x1b[?2026h\x1b[?7l'
export const RAW_END_FRAME = '\x1b[?7h\x1b[?2026l'

export const CursorUtils = {
  /**
   * Switch to the terminal alternate screen buffer.
   */
  enterAlternateScreen(): void {
    process.stdout.write('\x1b[?1049h')
  },

  /**
   * Return to the terminal primary screen buffer.
   */
  exitAlternateScreen(): void {
    process.stdout.write(RAW_EXIT_ALT_SCREEN)
  },

  /**
   * Hide the cursor in the terminal
   */
  hide(): void {
    process.stdout.write(RAW_HIDE_CURSOR)
  },

  /**
   * Show the cursor in the terminal
   */
  show(): void {
    process.stdout.write(RAW_SHOW_CURSOR)
  },

  /**
   * Clear the full screen and move the cursor to the top-left corner.
   */
  clearScreen(): void {
    process.stdout.write(RAW_CLEAR_SCREEN)
  },

  /**
   * Clean up terminal state - restore cursor and disable raw mode.
   * Used when exiting interactive mode.
   */
  cleanup(): void {
    CursorUtils.show()
    if (process.stdin.setRawMode) {
      process.stdin.setRawMode(false)
    }
    process.stdin.pause()
  },
}

/**
 * Console utilities for progress display and line clearing
 */
export const ConsoleUtils = {
  /**
   * Default line width for clearing progress messages
   */
  LINE_WIDTH: 80,

  /**
   * Show a progress message on the current line (overwrites previous content).
   * Written to stderr so stdout stays clean for --json / piped output, and only
   * when stderr is a TTY outside CI — the \r animation is just noise in logs.
   * Cut to the terminal width, since a wrapped line can't be overwritten; only
   * after the TTY check, so a piped run never loads the width tables to measure it.
   */
  showProgress(message: string): void {
    if (!process.stderr.isTTY || isCI()) return
    const line = truncatePlainText(message, process.stderr.columns || ConsoleUtils.LINE_WIDTH)
    process.stderr.write(`\r${' '.repeat(ConsoleUtils.LINE_WIDTH)}\r${line}`)
  },

  /**
   * Clear the current progress line
   */
  clearProgress(): void {
    if (!process.stderr.isTTY || isCI()) return
    process.stderr.write(`\r${' '.repeat(ConsoleUtils.LINE_WIDTH)}\r`)
  },
}

import type { Key } from 'node:readline'
import * as readline from 'node:readline'

const ESCAPE_CODE_TIMEOUT_MS = 25

type KeypressListener = (str: string, key: Key) => void

export type KeypressSession = {
  close: () => void
}

export const TerminalInput = {
  startKeypressSession(onKeypress: KeypressListener): KeypressSession {
    const rl = readline.createInterface({
      input: process.stdin,
      escapeCodeTimeout: ESCAPE_CODE_TIMEOUT_MS,
      terminal: true,
    })

    readline.emitKeypressEvents(process.stdin, rl)
    if (process.stdin.setRawMode) {
      process.stdin.setRawMode(true)
    }
    process.stdin.resume()
    process.stdin.on('keypress', onKeypress)

    return {
      close: () => {
        process.stdin.off('keypress', onKeypress)
        rl.close()
        if (process.stdin.setRawMode) {
          process.stdin.setRawMode(false)
        }
        process.stdin.pause()
      },
    }
  },

  /**
   * Settles once what has been typed so far has reached the keypress session: after the event loop
   * has looked at its inputs, however long it was busy. A timer can run before that.
   */
  afterPendingKeys(): Promise<void> {
    return new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
  },

  /**
   * Raw mode with nobody reading yet: what is typed is neither printed nor lost, and reaches the
   * keypress session that starts next. If none will, call what is returned: it obeys a Ctrl-C that
   * was typed meanwhile, and gives the terminal back.
   */
  holdKeys(): () => Promise<void> {
    try {
      process.stdin.setRawMode?.(true)
    } catch {
      // The picker asks for raw mode again, and says what to do when the terminal refuses.
      return async () => {}
    }
    return async () => {
      const session = TerminalInput.startKeypressSession((_str, key) => {
        if (key?.ctrl && key.name === 'c') process.exit(130)
      })
      await TerminalInput.afterPendingKeys()
      session.close()
    }
  },

  promptForConfirmation(prompt: string, defaultValue = true): Promise<boolean> {
    return new Promise((resolve) => {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        terminal: true,
      })

      const finish = (value: boolean) => {
        rl.close()
        resolve(value)
      }

      rl.question(prompt, (answer) => {
        const normalizedAnswer = answer.trim().toLowerCase()
        if (normalizedAnswer === '') {
          finish(defaultValue)
          return
        }

        finish(normalizedAnswer === 'y' || normalizedAnswer === 'yes')
      })

      rl.on('SIGINT', () => finish(false))
    })
  },

  promptForImmediateConfirmation(prompt: string, defaultValue = true): Promise<boolean> {
    return new Promise((resolve) => {
      process.stdout.write(prompt)

      // Replaced synchronously below before any keypress can call finish(),
      // so the placeholder body is unreachable. (The `v8 ignore next` form
      // is not honored by coverage-v8 here; the block form is.)
      /* v8 ignore start */
      let cleanup = () => {}
      /* v8 ignore stop */
      const finish = (value: boolean) => {
        cleanup()
        process.stdout.write('\n')
        resolve(value)
      }

      try {
        const session = TerminalInput.startKeypressSession((str, key) => {
          // readline passes no str for Esc, arrows and other special keys.
          const normalized = (str ?? '').trim().toLowerCase()

          if (key.name === 'return' || key.name === 'enter') {
            finish(defaultValue)
            return
          }

          if (normalized === 'y') {
            finish(true)
            return
          }

          if (normalized === 'n') {
            finish(false)
            return
          }

          if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
            finish(false)
          }
        })

        cleanup = () => {
          session.close()
        }
      } catch {
        TerminalInput.promptForConfirmation(prompt, defaultValue)
          .then(resolve)
          .catch(() => resolve(false))
      }
    })
  },
}

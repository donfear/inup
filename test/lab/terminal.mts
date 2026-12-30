import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import unicode11 from '@xterm/addon-unicode11'
import type { Terminal as XtermTerminal } from '@xterm/headless'
import xterm from '@xterm/headless'

const HOST = fileURLToPath(new URL('./pty-host.py', import.meta.url))

/** What probe.cjs prints when inup has nothing left to do. */
const IDLE_MARK = '\x1b]7777;idle\x07'

/** Before each record of the host: its type, when it happened, how many bytes follow. */
const RECORD_HEADER = 1 + 8 + 4

export interface ExitReport {
  exitCode: number | null
  signal: string | null
  /** Processor time, all threads. */
  cpuMs: number
  maxRssMb: number
  /** What the processor ran for it. Null where that can't be asked. */
  instructions: number | null
  /** The terminal's line settings (raw mode, echo) are back to what they were. */
  terminalRestored: boolean
}

/** One update of the screen, and the text on it afterwards. */
export interface Paint {
  /** Milliseconds since launch, when its last byte arrived. */
  at: number
  bytes: number
  /** How often the whole screen was erased in it. */
  clears: number
  alternate: boolean
  lines: string[]
}

/** A stretch of equally styled text. Colors are `#rrggbb`, a palette index, or null for the default. */
export interface Run {
  x: number
  text: string
  fg: string | null
  bg: string | null
  bold: boolean
  dim: boolean
  inverse: boolean
}

export interface TerminalOptions {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  columns: number
  rows: number
}

const KEYS: Record<string, string> = {
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
  enter: '\r',
  tab: '\t',
  space: ' ',
  esc: '\x1b',
  backspace: '\x7f',
  'ctrl-c': '\x03',
}
export const KEY_NAMES = Object.keys(KEYS)

/** What a terminal sends for a key. */
function bytesOf(key: string): string {
  const bytes = KEYS[key] ?? (key.length === 1 ? key : null)
  if (bytes === null) throw new Error(`unknown key "${key}"; use a character or ${KEY_NAMES}`)
  return bytes
}

/** The mark before everything a terminal is to show at once. */
const BEGIN_UPDATE = '\x1b[?2026h'

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Waits for something, but not forever: `still running after 30 s` is an error. */
export function within<T>(ms: number, wait: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still running after ${ms / 1000} s`)), ms)
  })
  return Promise.race([wait, late]).finally(() => clearTimeout(timer))
}

/** The Python that runs the host. Throws with the reason when there can't be a terminal here. */
export function findPython(PATH = process.env.PATH ?? ''): string {
  if (process.platform === 'win32') throw new Error('the lab needs a Unix system')
  // The function is the newest thing the host uses.
  const script = 'import os, sys; os.waitstatus_to_exitcode; print(sys.executable)'
  const options = { encoding: 'utf8', env: { PATH } } as const
  const { status, stdout } = spawnSync('python3', ['-I', '-c', script], options)
  if (status !== 0) throw new Error('the lab needs python3 in the PATH, 3.9 or newer')
  return stdout.trim()
}
let python = ''

/** Why no program can run in a terminal here, for tests to skip themselves. */
export function noTerminal(): string {
  try {
    python ||= findPython()
    return ''
  } catch (error) {
    return (error as Error).message
  }
}

/** A program running in a real pseudo-terminal, drawn by a real terminal emulator. */
export class LabTerminal {
  readonly paints: Paint[] = []
  /** Things no program should send, whatever is on the screen. */
  readonly protocolIssues = new Set<string>()
  /** Settles when the program has ended and everything it drew is on the screen. See `ended`. */
  readonly exited: Promise<ExitReport>
  exit: ExitReport | null = null
  raw = ''
  cursorVisible = true
  /** Set at exit: text printed after the program would carry its colors. */
  leavesColor = false
  /** The keys pressed so far. */
  readonly keys: string[] = []
  /** Milliseconds to wait before each key, for a person who is watching. See watch.mts. */
  pace = 0
  /** Called after every update of the screen. */
  onPaint = () => {}
  /** When each key reached the program, on the same clock as the paints. */
  private readonly keysAt: number[] = []
  private readonly decoder = new TextDecoder()
  private readonly host: ChildProcess
  /** Why there is no program to wait for, and no report of its end either. */
  private broken: Error | null = null
  private readonly emulator: XtermTerminal
  private idleMarks = 0
  private enteringAlternate = false
  private unpainted = { bytes: 0, clears: 0 }

  constructor(options: TerminalOptions) {
    python ||= findPython()
    this.emulator = new xterm.Terminal({
      cols: options.columns,
      rows: options.rows,
      allowProposedApi: true,
      scrollback: 5000,
    })
    // Emoji take two columns, as in every current terminal. xterm.js defaults to older tables.
    this.emulator.loadAddon(new unicode11.Unicode11Addon())
    this.emulator.unicode.activeVersion = '11'
    this.watchProtocol()
    this.host = spawn(
      python,
      ['-I', HOST, `${options.columns}x${options.rows}`, options.command, ...options.args],
      { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'inherit', 'pipe', 'pipe'] }
    )
    this.host.stdin?.on('error', () => {}) // Keys pressed as the program exits have no reader.
    this.host.stdio[3]?.on('error', () => {})
    let received = Buffer.alloc(0)
    this.host.stdout?.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])
      while (received.length >= RECORD_HEADER) {
        const end = RECORD_HEADER + received.readUInt32BE(9)
        if (received.length < end) break
        const at = received.readDoubleBE(1)
        if (received[0] === 0x44 /* D */) this.draw(at, received.subarray(RECORD_HEADER, end))
        else this.keysAt.push(at)
        received = received.subarray(end)
      }
    })

    let status = ''
    this.host.stdio[4]?.on('data', (chunk: Buffer) => {
      status += chunk
    })
    this.exited = new Promise((resolve, reject) => {
      this.host.on('error', reject)
      this.host.on('close', () => {
        if (!status) {
          reject(new Error('the pseudo-terminal was closed'))
          return
        }
        const report = JSON.parse(status) as ExitReport
        // Print a character the way the shell would next, look at it, and take it back.
        this.emulator.write('X', () => {
          const { active } = this.emulator.buffer
          const cell = active.getLine(active.baseY + active.cursorY)?.getCell(active.cursorX - 1)
          this.leavesColor = cell?.isAttributeDefault() === false
          this.emulator.write('\b \b', () => {
            this.exit = report
            resolve(report)
          })
        })
      })
    })
    this.exited.catch((error: Error) => {
      this.broken = error
    })
  }

  get columns(): number {
    return this.emulator.cols
  }

  get rows(): number {
    return this.emulator.rows
  }

  /** Whether the program is on the alternate screen, where full-screen programs draw. */
  get alternate(): boolean {
    return this.emulator.buffer.active.type === 'alternate'
  }

  private draw(at: number, bytes: Buffer): void {
    const received = this.decoder.decode(bytes, { stream: true })
    const text = received.replaceAll(IDLE_MARK, '')
    this.raw += text
    this.unpainted.bytes += text.length
    this.unpainted.clears += text.split('\x1b[2J').length - 1
    this.emulator.write(received, () => {
      if (!text) return
      // Between "begin" and "end synchronized update" a terminal shows nothing yet.
      if (this.emulator.modes.synchronizedOutputMode) return
      this.paints.push({
        at,
        ...this.unpainted,
        alternate: this.alternate,
        lines: this.lines(),
      })
      this.unpainted = { bytes: 0, clears: 0 }
      this.onPaint()
    })
  }

  private watchProtocol(): void {
    const { parser, buffer } = this.emulator
    parser.registerOscHandler(7777, () => {
      this.idleMarks++
      return true
    })
    const cursor = (visible: boolean) => (params: (number | number[])[]) => {
      if (params.includes(25)) this.cursorVisible = visible
      this.enteringAlternate = visible && params.includes(1049)
      return false
    }
    parser.registerCsiHandler({ prefix: '?', final: 'h' }, cursor(true))
    parser.registerCsiHandler({ prefix: '?', final: 'l' }, cursor(false))
    // After a character in the last column the cursor waits on top of it. xterm.js then erases
    // nothing, but xterm, Terminal.app and others erase that character.
    parser.registerCsiHandler({ final: 'K' }, (params) => {
      if (buffer.active.cursorX === this.columns && (params[0] ?? 0) === 0) {
        this.protocolIssues.add(
          'erases to the end of the line right after filling the last column, which wipes that column in xterm and Terminal.app'
        )
      }
      return false
    })
    this.emulator.onScroll(() => {
      // xterm.js also reports the switch to the alternate screen itself.
      const switched = this.enteringAlternate
      this.enteringAlternate = false
      if (this.alternate && !switched) {
        this.protocolIssues.add('scrolled the full-screen view: a frame was taller than the screen')
      }
    })
  }

  /** The text on the screen, one string per row, spaces at the end removed. */
  lines(): string[] {
    // Halfway through a synchronized update a terminal still shows what was there before.
    const shown = this.paints.at(-1)
    if (shown && this.emulator.modes.synchronizedOutputMode) return shown.lines
    const buffer = this.emulator.buffer.active
    return Array.from(
      { length: this.rows },
      (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? ''
    )
  }

  /** The character in every cell. The second half of a wide character is an empty string. */
  grid(): string[][] {
    const buffer = this.emulator.buffer.active
    return Array.from({ length: this.rows }, (_, y) => {
      const line = buffer.getLine(buffer.baseY + y)
      return Array.from({ length: this.columns }, (_, x) => {
        const cell = line?.getCell(x)
        return cell?.getWidth() === 0 ? '' : cell?.getChars() || ' '
      })
    })
  }

  /** Everything printed on the normal screen, scrolled-off lines included. */
  transcript(): string {
    const buffer = this.emulator.buffer.normal
    return Array.from(
      { length: buffer.length },
      (_, y) => buffer.getLine(y)?.translateToString(true) ?? ''
    )
      .join('\n')
      .trim()
  }

  /** The screen with its colors, one list of runs per row. */
  styled(): Run[][] {
    const buffer = this.emulator.buffer.active
    return Array.from({ length: this.rows }, (_, y) => {
      const line = buffer.getLine(buffer.baseY + y)
      const runs: Run[] = []
      for (let x = 0; line && x < this.columns; x++) {
        const cell = line.getCell(x)
        if (!cell || cell.getWidth() === 0) continue
        const color = (value: number, isDefault: boolean, isRgb: boolean) =>
          isDefault ? null : isRgb ? `#${value.toString(16).padStart(6, '0')}` : String(value)
        const style = {
          fg: color(cell.getFgColor(), cell.isFgDefault(), cell.isFgRGB()),
          bg: color(cell.getBgColor(), cell.isBgDefault(), cell.isBgRGB()),
          bold: cell.isBold() !== 0,
          dim: cell.isDim() !== 0,
          inverse: cell.isInverse() !== 0,
        }
        const last = runs.at(-1)
        const text = cell.getChars() || ' '
        if (
          last &&
          last.fg === style.fg &&
          last.bg === style.bg &&
          last.bold === style.bold &&
          last.dim === style.dim &&
          last.inverse === style.inverse
        ) {
          last.text += text
        } else {
          runs.push({ x, text, ...style })
        }
      }
      return runs
    })
  }

  /**
   * Waits until the program has handled everything sent to it so far and drawn the result, or has
   * ended. Answers it is still waiting for from the network do not count: see LabApp.settle.
   */
  async idle(): Promise<void> {
    const drawn = (marks: number) => () => this.exit !== null || this.idleMarks >= marks
    await this.waitFor(drawn(1), 'the program to start')
    const marks = this.idleMarks + 1
    this.control('signal USR2')
    await this.waitFor(drawn(marks), 'the program to react')
  }

  /** Waits until `found` is true. Throws with the screen when it never is. */
  async waitFor(found: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
    const start = performance.now()
    while (!found()) {
      if (this.broken) throw this.broken
      if (this.exit || performance.now() - start > timeoutMs) {
        const why = this.exit ? 'the program ended first' : `not within ${timeoutMs} ms`
        throw new Error(`waited for ${what}: ${why}\n${this.lines().join('\n')}`)
      }
      await sleep(5)
    }
  }

  /** Waits for the program to end by itself. One that doesn't is an error. */
  ended(timeoutMs = 30_000): Promise<ExitReport> {
    return within(timeoutMs, this.exited)
  }

  /** Presses one key: a name from KEY_NAMES or a character. Resolves without waiting for a reaction. */
  send(key: string): void {
    this.host.stdin?.write(bytesOf(key))
    this.keys.push(key)
  }

  /**
   * Sends keys in one write, as a connection that stutters or a turned wheel delivers them, and waits
   * until they are all handled. Resolves to what was sent to the screen meanwhile.
   */
  async pressTogether(keys: string[]): Promise<{ updates: number; bytes: number }> {
    const before = this.raw.length
    this.host.stdin?.write(keys.map(bytesOf).join(''))
    this.keys.push(...keys)
    await this.idle()
    const sent = this.raw.slice(before)
    return { updates: sent.split(BEGIN_UPDATE).length - 1, bytes: Buffer.byteLength(sent) }
  }

  /**
   * Presses one key and waits until it has been handled. Resolves to how long the first reaction
   * took, or null when the screen did not change.
   */
  async press(key: string): Promise<number | null> {
    if (this.pace > 0) await sleep(this.pace)
    const pressed = this.keysAt.length
    this.send(key)
    await this.idle()
    const pressedAt = this.keysAt[pressed]
    const reaction = this.paints.find((paint) => paint.at > pressedAt)
    return reaction ? reaction.at - pressedAt : null
  }

  async resize(columns: number, rows: number): Promise<void> {
    this.emulator.resize(columns, rows)
    this.control(`resize ${columns}x${rows}`)
    await this.idle()
  }

  /** Makes the program draw everything again, by telling it the size changed when it did not. */
  async redraw(): Promise<void> {
    this.control('signal WINCH')
    await this.idle()
  }

  private control(line: string): void {
    ;(this.host.stdio[3] as NodeJS.WritableStream | null)?.write(`${line}\n`)
  }

  /** Ends the program if it is still running. */
  async close(): Promise<void> {
    if (!this.exit) this.host.kill('SIGTERM')
    await this.exited.catch(() => {})
    this.emulator.dispose()
  }
}

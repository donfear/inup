import { existsSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LabTerminal, Run } from './terminal.mts'

// The lab's pickers run in terminals nobody sees. `pnpm lab watch` is a window onto them: it
// listens on a socket, and every picker, from whichever command, sends its screen there.

export const SOCKET_NAME = 'inup-lab-watch.sock'
const SOCKET = join(tmpdir(), SOCKET_NAME)

/** What a picker sends after every update. Always the whole screen, so a viewer can join late. */
export interface Frame {
  title: string
  columns: number
  rows: number
  /** The last keys pressed. */
  keys: string[]
  ended: boolean
  cells: string[][]
  runs: Run[][]
}

/** Calls `read` with every complete line. What is cut off when the other side dies is dropped. */
function onLine(socket: Socket, read: (line: string) => void): void {
  let text = ''
  socket.setEncoding('utf8').on('data', (chunk) => {
    const lines = (text + chunk).split('\n')
    text = lines.pop() ?? ''
    lines.forEach(read)
  })
}

/** Shows `terminal` to whoever is watching, now or later. */
export function mirror(terminal: LabTerminal, title: string, path = SOCKET): void {
  let viewer: Socket | null = null
  const show = () => {
    if (!viewer || viewer.connecting) return
    const { columns, rows, exit } = terminal
    const frame: Frame = {
      title,
      columns,
      rows,
      keys: terminal.keys.slice(-12),
      ended: exit !== null,
      cells: terminal.grid(),
      runs: terminal.styled(),
    }
    viewer.write(`${JSON.stringify(frame)}\n`)
  }
  const connect = () => {
    if (viewer || !existsSync(path)) return
    const socket = createConnection(path)
    viewer = socket
    socket.unref()
    socket.on('connect', show)
    socket.on('error', () => {}) // Nobody is watching: the file is left from a killed viewer.
    socket.on('close', () => {
      viewer = null
      terminal.pace = 0
    })
    onLine(socket, (line) => {
      terminal.pace = Number(line)
    })
  }
  connect()
  const retry = setInterval(connect, 250).unref()
  terminal.onPaint = show
  const end = () => {
    clearInterval(retry)
    show()
    viewer?.end()
  }
  terminal.exited.then(end, end)
}

function style({ fg, bg, bold, dim, inverse }: Run): string {
  const color = (kind: number, value: string | null) => {
    if (value === null) return []
    if (!value.startsWith('#')) return [kind, 5, value]
    return [kind, 2, ...[1, 3, 5].map((at) => Number.parseInt(value.slice(at, at + 2), 16))]
  }
  const codes = [0, bold && 1, dim && 2, inverse && 7].filter((code) => code !== false)
  return `\x1b[${[...codes, ...color(38, fg), ...color(48, bg)].join(';')}m`
}

/** Everything the viewer's window of `columns` by `rows` shows. */
export function drawFrame(
  frame: Frame | null,
  others: number,
  columns: number,
  rows: number
): string {
  const lines: string[] = []
  let status = 'waiting for pnpm lab, in another window'
  if (frame) {
    status = [
      `${frame.title} ${frame.columns}x${frame.rows}`,
      frame.ended && 'ended',
      others > 0 && `${others} more running`,
      (frame.columns > columns || frame.rows >= rows) &&
        `make this window ${frame.columns}x${frame.rows + 1} to see all of it`,
      frame.keys.length > 0 && `keys: ${frame.keys.join(' ')}`,
    ]
      .filter(Boolean)
      .join(' · ')
    for (const [y, runs] of frame.runs.entries()) {
      const text = runs
        .filter((run) => run.x < columns)
        .map((run, index) => {
          const end = Math.min(runs[index + 1]?.x ?? frame.columns, columns)
          return style(run) + frame.cells[y].slice(run.x, end).join('')
        })
      // Where the picker's window ends, unless that is where this one ends.
      lines.push(`${text.join('')}\x1b[0;2m${frame.columns < columns ? '│' : ''}`)
    }
    if (frame.columns < columns) lines.push(`\x1b[0;2m${'─'.repeat(frame.columns)}┘`)
  }
  const top = `\x1b[0;7m${status.slice(0, columns).padEnd(columns)}`
  // Each line is erased before it is drawn: erasing after its last column would wipe that column.
  return `\x1b[?2026h${Array.from(
    { length: rows },
    (_, y) => `\x1b[${y + 1};1H\x1b[0m\x1b[K${[top, ...lines][y] ?? ''}`
  ).join('')}\x1b[0m\x1b[?2026l`
}

function someoneListens(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path)
    socket.on('error', () => resolve(false))
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })
}

/** The viewer. Shows one picker until it ends, then the newest one that is still running. */
export async function watch(pace: number): Promise<void> {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('watch draws on a terminal: run it in one')
  if (!(pace >= 0)) throw new Error('--pace takes milliseconds, such as 300')
  if (await someoneListens(SOCKET)) throw new Error('a watch window is already open')
  rmSync(SOCKET, { force: true })

  const running = new Map<Socket, Frame>()
  let current: Socket | null = null
  let frame: Frame | null = null
  let planned = false
  const draw = () => {
    planned = false
    const others = running.size - (current ? 1 : 0)
    stdout.write(drawFrame(frame, others, stdout.columns, stdout.rows))
  }
  // Pickers can draw faster than anyone can see.
  const plan = () => {
    if (planned) return
    planned = true
    setTimeout(draw, 16)
  }

  const server = createServer((socket) => {
    socket.write(`${pace}\n`)
    socket.on('error', () => {})
    onLine(socket, (line) => {
      const received = JSON.parse(line) as Frame
      running.set(socket, received)
      current ??= socket
      if (current === socket) frame = received
      plan()
    })
    socket.on('close', () => {
      running.delete(socket)
      if (current === socket) {
        current = [...running.keys()].at(-1) ?? null
        if (current) frame = running.get(current) ?? null
        else if (frame) frame = { ...frame, ended: true }
      }
      plan()
    })
  })
  server.listen(SOCKET)

  const quit = () => {
    rmSync(SOCKET, { force: true })
    stdin.setRawMode(false)
    stdout.write('\x1b[0m\x1b[?25h\x1b[?1049l', () => process.exit(0))
  }
  stdin.setRawMode(true)
  stdin.on('data', (key) => {
    if (['q', '\x03'].includes(String(key))) quit()
  })
  process.on('SIGTERM', quit)
  process.on('SIGHUP', quit)
  stdout.on('resize', plan)
  stdout.write('\x1b[?1049h\x1b[?25l')
  draw()
}

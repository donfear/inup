import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { screenOf } from '../../helpers/screen'
import { LabTerminal, noTerminal } from '../../lab/terminal.mts'
import { drawFrame, type Frame, mirror, SOCKET_NAME } from '../../lab/watch.mts'

const LAB = fileURLToPath(new URL('../../lab/cli.mts', import.meta.url))
// `pnpm lab watch` without the rest of the lab, which takes four times as long to start.
const WATCH = `import(${JSON.stringify(new URL('../../lab/watch.mts', import.meta.url).href)}).then(
  ({ watch }) => watch(0))`

const plain = { fg: null, bg: null, bold: false, dim: false, inverse: false }
const frame = (over: Partial<Frame> = {}): Frame => ({
  title: 'mixed',
  columns: 10,
  rows: 3,
  keys: ['down', 'space'],
  ended: false,
  // The emoji is two cells wide: its second cell is empty.
  cells: [[...'first     '], [...'redmarked '], ['🚀', '', ...'last    ']],
  runs: [
    [{ x: 0, text: 'first     ', ...plain }],
    [
      { x: 0, text: 'red', ...plain, fg: '#ff0000' },
      { x: 3, text: 'marked ', ...plain, bg: '4', bold: true },
    ],
    [{ x: 0, text: '🚀last    ', ...plain }],
  ],
  ...over,
})

describe('drawFrame', () => {
  it('shows the screen under a line that says what is running and what was pressed', async () => {
    const { text, scrolledLines } = await screenOf(drawFrame(frame(), 2, 60, 8), 60, 8)
    expect(text[0]).toContain('mixed 10x3')
    expect(text[0]).toContain('down space')
    expect(text[0]).toContain('2 more running')
    expect(text.slice(1, 5)).toEqual(['first     │', 'redmarked │', '🚀last    │', '──────────┘'])
    expect(scrolledLines).toBe(0)
  })

  it('keeps the colors', () => {
    const output = drawFrame(frame(), 0, 60, 8)
    expect(output).toContain('\x1b[0;38;2;255;0;0mred')
    expect(output).toContain('\x1b[0;1;48;5;4mmarked')
  })

  it('cuts off what does not fit, says so, and leaves the window as it is', async () => {
    const { text, scrolledLines } = await screenOf(drawFrame(frame(), 0, 5, 3), 5, 3)
    expect(text.slice(1)).toEqual(['first', 'redma'])
    expect(scrolledLines).toBe(0)
    expect(drawFrame(frame(), 0, 60, 3)).toContain('make this window 10x4')
    expect(drawFrame(frame(), 0, 60, 4)).not.toContain('make this window')
  })

  it('leaves nothing of a larger screen behind', async () => {
    const small = frame({
      columns: 2,
      rows: 1,
      cells: [['a', 'b']],
      runs: [[{ x: 0, text: 'ab', ...plain }]],
    })
    const output = drawFrame(frame(), 0, 60, 8) + drawFrame(small, 0, 60, 8)
    expect((await screenOf(output, 60, 8)).text.slice(1)).toEqual([
      'ab│',
      '──┘',
      '',
      '',
      '',
      '',
      '',
    ])
  })

  it('says what to do while nothing is running, and when a picker has ended', async () => {
    expect((await screenOf(drawFrame(null, 0, 60, 8), 60, 8)).text[0]).toContain(
      'waiting for pnpm lab'
    )
    const ended = drawFrame(frame({ ended: true }), 0, 60, 8)
    expect((await screenOf(ended, 60, 8)).text[0]).toContain('ended')
  })
})

// Sockets and pseudo-terminals as Unix has them; the lab itself does not run on Windows either.
const why = noTerminal()
describe.skipIf(why)(`pnpm lab watch${why && `, skipped: ${why}`}`, () => {
  let directory: string
  const open: LabTerminal[] = []

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'inup-watch-'))
  })
  afterEach(async () => {
    await Promise.all(open.splice(0).map((terminal) => terminal.close()))
    rmSync(directory, { recursive: true, force: true })
  })

  function start(args: string[], columns: number, rows: number): LabTerminal {
    const env = { PATH: process.env.PATH ?? '', TERM: 'xterm-256color', TMPDIR: directory }
    const command = process.execPath
    const terminal = new LabTerminal({ command, args, cwd: directory, env, columns, rows })
    open.push(terminal)
    return terminal
  }

  const viewer = (...args: string[]) => start(args.length > 0 ? args : ['-e', WATCH], 60, 12)

  /** A program that shows its name and the keys it gets, mirrored to the viewer. */
  function program(name: string): LabTerminal {
    const body = `
      process.on('SIGUSR2', () => process.stdout.write('\\x1b]7777;idle\\x07'))
      process.stdin.setRawMode(true)
      process.stdin.on('data', (key) => String(key) === 'q' ? process.exit(0) : process.stdout.write('<' + key + '>'))
      process.stdout.write('I am ${name} \\x1b]7777;idle\\x07')`
    const terminal = start(['-e', body], 30, 4)
    mirror(terminal, name, join(directory, SOCKET_NAME))
    return terminal
  }

  const shows = (terminal: LabTerminal, text: string) =>
    terminal.waitFor(() => terminal.lines().join('\n').includes(text), text)

  it('shows a picker while it is used', async () => {
    const window = viewer()
    await shows(window, 'waiting for')
    const app = program('one')
    await shows(window, 'I am one')
    await app.press('x')
    await shows(window, 'I am one <x>')
    expect(window.lines()[0]).toContain('one 30x4')
  })

  it('joins one that was open before it', async () => {
    const app = program('early')
    await app.idle()
    await shows(viewer(), 'I am early')
  })

  it('goes on to another one when the first ends, and keeps the last screen', async () => {
    const window = viewer()
    await shows(window, 'waiting for')
    const first = program('one')
    await shows(window, 'I am one')
    const second = program('two')
    await shows(window, '1 more running')
    first.send('q')
    await shows(window, 'I am two')
    second.send('q')
    await shows(window, 'ended')
    expect(window.lines().join('\n')).toContain('I am two')
  })

  it('survives a picker that is cut off in the middle of sending its screen', async () => {
    const window = viewer()
    await shows(window, 'waiting for')
    const socket = createConnection(join(directory, SOCKET_NAME))
    const whole = JSON.stringify(frame({ title: 'whole' }))
    socket.end(`${whole}\n${whole.replace('whole', 'half').slice(0, 80)}`)
    await shows(window, 'ended')
    expect(window.lines()[0]).toContain('whole')
    program('next')
    await shows(window, 'I am next')
  })

  it('slows the keys down to the pace of a person, and back when it is closed', async () => {
    const window = viewer(LAB, 'watch', '--pace', '400')
    await shows(window, 'waiting for')
    const app = program('one')
    await shows(window, 'I am one')
    await app.waitFor(() => app.pace === 400, 'the pace')
    const start = performance.now()
    await app.press('x')
    expect(performance.now() - start).toBeGreaterThan(390)
    window.send('q')
    await window.exited
    await app.waitFor(() => app.pace === 0, 'the usual pace')
  })

  it('gives the terminal back, also after Ctrl+C', async () => {
    for (const key of ['q', 'ctrl-c']) {
      const window = viewer()
      await shows(window, 'waiting for')
      window.send(key)
      expect(await window.exited).toMatchObject({ exitCode: 0, terminalRestored: true })
      expect(window).toMatchObject({ alternate: false, cursorVisible: true, leavesColor: false })
    }
  })

  it('takes over from one that was killed, but not from one that is open', async () => {
    const killed = viewer()
    await shows(killed, 'waiting for')
    await killed.close()
    await shows(viewer(), 'waiting for')
    const third = viewer(LAB, 'watch')
    expect(await third.exited).toMatchObject({ exitCode: 2 })
    expect(third.transcript()).toContain('already open')
  })
})

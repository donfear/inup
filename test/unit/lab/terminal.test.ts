import { afterEach, describe, expect, it } from 'vitest'
import { checkExit, checkProtocol, checkRedraw } from '../../lab/checks.mts'
import { findPython, LabTerminal, noTerminal } from '../../lab/terminal.mts'

// Small programs in a real pseudo-terminal, each with one mistake that inup must never make.
const why = noTerminal()

const SMALL = {
  cwd: process.cwd(),
  env: { PATH: process.env.PATH ?? '', TERM: 'xterm-256color' },
  columns: 20,
  rows: 5,
}
let terminal: LabTerminal | undefined
afterEach(() => terminal?.close())

/** `draw` is called at the start, and `redraw` when the window changes. */
async function run(body: string): Promise<LabTerminal> {
  const program = `
    const idle = () => process.stdout.write('\\x1b]7777;idle\\x07')
    process.on('SIGUSR2', () => setTimeout(idle, 20))
    const write = (text) => process.stdout.write(text)
    process.stdin.setRawMode(true)
    process.stdin.on('data', (key) => String(key) === 'q' ? quit() : onKey(String(key)))
    let onKey = () => {}
    let quit = () => { process.stdin.setRawMode(false); write('\\x1b[0m\\x1b[?25h\\x1b[?1049l'); process.exit(0) }
    ${body}
    idle()`
  terminal = new LabTerminal({
    ...SMALL,
    command: process.execPath,
    args: ['-e', program],
  })
  await terminal.idle()
  return terminal
}

const checks = (findings: { check: string }[]) => findings.map((finding) => finding.check)

it.skipIf(process.platform === 'win32')('says at once that python3 is missing', () => {
  expect(() => findPython('/nowhere')).toThrow('the lab needs python3 in the PATH, 3.9 or newer')
})

describe.skipIf(why)(`LabTerminal${why && `, skipped: ${why}`}`, () => {
  it('shows what a program draws, and times its reaction to a key', async () => {
    const app = await run(`onKey = (key) => write('[' + key + ']')`)
    expect(await app.press('a')).toBeGreaterThan(0)
    await app.press('b')
    expect(app.lines()[0]).toBe('[a][b]')
    app.send('q')
    expect(await app.ended()).toMatchObject({ exitCode: 0, signal: null, terminalRestored: true })
    expect(checkExit(app, 0)).toEqual([])
    expect(checks(checkExit(app, 1))).toEqual(['exit'])
  })

  it('reports the instructions the program ran, where the system can tell', async () => {
    const app = await run('for (let i = 0, sum = 0; i < 2e7; i++) sum += i; process.exit(0)')
    const { instructions } = await app.ended()
    if (process.platform === 'darwin') expect(instructions).toBeGreaterThan(2e7)
    else expect(instructions).toBeNull()
  })

  it('answers null for a key that changes nothing', async () => {
    const app = await run('')
    expect(await app.press('x')).toBeNull()
  })

  it('waits for a slow reaction instead of guessing that there is none', async () => {
    const app = await run(
      `onKey = () => { const end = Date.now() + 300; while (Date.now() < end); write('late') }`
    )
    expect(await app.press('x')).toBeGreaterThan(250)
    expect(app.lines()[0]).toBe('late')
  })

  it('shows nothing of an update before all of it is there', async () => {
    const app = await run(`
      write('\\x1b[?1049hbefore')
      onKey = (key) => write(key === 'a' ? '\\x1b[?2026h\\x1b[Haft' : 'er!\\x1b[?2026l')`)
    await app.press('a')
    expect(app.lines()[0]).toBe('before')
    await app.press('b')
    expect(app.lines()[0]).toBe('after!')
  })

  it('finds a screen that an update left wrong', async () => {
    const app = await run(`
      let text = 'long text'
      write('\\x1b[?1049h' + text)
      onKey = () => { text = 'short'; write('\\x1b[H' + text) }
      process.on('SIGWINCH', () => write('\\x1b[2J\\x1b[H' + text))`)
    expect(await checkRedraw(app)).toEqual([])
    await app.press('x')
    const [finding] = await checkRedraw(app)
    expect(finding).toEqual({
      check: 'stale-text',
      detail: 'line 1 read "shorttext", redrawn it is "short"',
    })
  })

  it('finds a color that an update left wrong', async () => {
    const app = await run(`
      write('\\x1b[?1049h\\x1b[31mred')
      process.on('SIGWINCH', () => write('\\x1b[2J\\x1b[H\\x1b[32mred'))`)
    expect(checks(await checkRedraw(app))).toEqual(['stale-color'])
  })

  it('finds a frame that is too tall, and a line erased right after its last column', async () => {
    const app = await run(`write('\\x1b[?1049h' + 'x\\n'.repeat(6) + 'y'.repeat(20) + '\\x1b[K')`)
    expect(checks(checkProtocol(app))).toEqual(['protocol', 'protocol'])
  })

  it('accepts a terminal that is as it was but for a mark macOS sets until somebody reads', async () => {
    const script = 'mode=$(stty -g); stty raw; stty "$mode"'
    terminal = new LabTerminal({ ...SMALL, command: '/bin/sh', args: ['-c', script] })
    expect(await terminal.ended()).toMatchObject({ exitCode: 0, terminalRestored: true })
  })

  it('waits for the end only so long, and not at all for a program that can not start', async () => {
    const app = await run('')
    await expect(app.ended(50)).rejects.toThrow('still running after 0.05 s')
    const never = new LabTerminal({ ...SMALL, command: 'node', args: [], cwd: '/nowhere' })
    await expect(never.idle()).rejects.toThrow('ENOENT')
    await never.close()
  })

  it('finds a terminal that was not given back', async () => {
    const app = await run(`
      write('\\x1b[?1049h\\x1b[?25l\\x1b[31m')
      quit = () => process.kill(process.pid, 'SIGKILL')`)
    app.send('q')
    expect((await app.ended()).signal).toBe('SIGKILL')
    expect(checks(checkExit(app, 0))).toEqual([
      'exit',
      'terminal-left-raw',
      'cursor-left-hidden',
      'left-on-alternate-screen',
      'color-left-on',
    ])
  })
})

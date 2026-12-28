import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LabApp, type LaunchOptions } from './app.mts'
import { checkFrame, checkProtocol, checkRedraw, type Finding, frameOf } from './checks.mts'
import { parseKeys, RESIZE } from './fuzz.mts'
import { measure } from './metrics.mts'
import { saveScreenshot } from './screenshot.mts'
import { sleep } from './terminal.mts'

// One picker that stays open between commands, so an agent can look, think and press the next key.
// It runs in a background process that the commands talk to over a socket.

/** Every session has a name, so that several agents can each have their own. */
const socketOf = (name: string) => join(tmpdir(), `inup-lab-${name}.sock`)
/** A forgotten session ends by itself. */
const IDLE_MS = 15 * 60_000

interface Request {
  command: string
  args: string[]
}

function describe(app: LabApp, findings: Finding[] = []): string {
  const { terminal } = app
  const edge = '─'.repeat(terminal.columns)
  const state = terminal.exit
    ? `ended with ${terminal.exit.signal ?? terminal.exit.exitCode}`
    : `${terminal.columns}x${terminal.rows}, ${app.picker().view}`
  const text = terminal.exit ? terminal.transcript() : terminal.lines().join('\n')
  const problems = findings.map((one) => `! ${one.check}: ${one.detail}`)
  return [edge, text, edge, state, ...problems].join('\n')
}

/** What a command prints, and whether it found something wrong. */
export interface Reply {
  text: string
  ok: boolean
}

async function answer(app: LabApp, { command, args }: Request): Promise<Reply> {
  const reply = (text: string, ok = true) => ({ text, ok })
  const { terminal } = app
  switch (command) {
    case 'press': {
      const lines: string[] = []
      const findings: Finding[] = []
      for (const key of parseKeys(args.join(' '))) {
        const resize = RESIZE.exec(key)
        if (resize) await terminal.resize(Number(resize[1]), Number(resize[2]))
        else {
          const reaction = await terminal.press(key)
          lines.push(
            `${key}: ${reaction === null ? 'nothing changed' : `${reaction.toFixed(1)} ms`}`
          )
        }
        await app.settle()
        if (terminal.exit) break
        const seen = [...checkFrame(frameOf(terminal)), ...(await checkRedraw(terminal))]
        findings.push(...seen.map((one) => ({ ...one, detail: `${one.detail} (after ${key})` })))
      }
      return reply(`${lines.join(', ')}\n${describe(app, findings)}`, findings.length === 0)
    }
    case 'send':
      // Without waiting for answers from the network, unlike press.
      for (const key of parseKeys(args.join(' '))) await terminal.press(key)
      return reply(describe(app))
    case 'type':
      for (const character of args.join(' ')) {
        await terminal.press(character === ' ' ? 'space' : character)
      }
      return reply(describe(app))
    case 'wait':
      await terminal.waitFor(
        () => new RegExp(args.join(' ')).test(terminal.lines().join('\n')),
        `"${args.join(' ')}"`
      )
      return reply(describe(app))
    case 'screen': {
      const findings = terminal.exit ? [] : checkFrame(frameOf(terminal))
      return reply(describe(app, findings), findings.length === 0)
    }
    case 'shot':
      saveScreenshot(terminal, args[0])
      return reply(`saved ${args[0]}`)
    case 'info':
      return reply(
        JSON.stringify(
          {
            directory: app.directory,
            metrics: measure(terminal.paints, [], app.blocks(), terminal.exit),
            protocol: checkProtocol(terminal).map((one) => one.detail),
            changedFiles: app.changedFiles(),
            installs: app.installs(),
            requests: app.registry.requests,
          },
          null,
          2
        )
      )
    default:
      throw new Error(`unknown command "${command}"`)
  }
}

/** The background process. */
export async function serve(options: LaunchOptions, name: string, early = false): Promise<void> {
  const path = socketOf(name)
  const app = await LabApp.launch(options)
  await (early ? app.terminal.idle() : app.settle())
  const clear = async () => {
    await app.close()
    rmSync(path, { force: true })
  }
  const end = () => clear().then(() => process.exit(0))
  const idle = setTimeout(end, IDLE_MS)
  rmSync(path, { force: true })
  createServer({ allowHalfOpen: true }, (socket) => {
    idle.refresh()
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk
    })
    socket.on('end', async () => {
      const request = JSON.parse(text) as Request
      if (request.command === 'close') {
        // Everything is gone before the answer: the next session may use the same name.
        await clear()
        socket.end(JSON.stringify({ text: 'closed', ok: true }), () => process.exit(0))
        return
      }
      const reply = await answer(app, request).catch((error: Error) => ({
        text: `error: ${error.message}`,
        ok: false,
      }))
      socket.end(JSON.stringify(reply))
    })
  }).listen(path)
  process.on('SIGTERM', end)
}

export function ask(name: string, command: string, args: string[] = []): Promise<Reply> {
  return new Promise((fulfil, reject) => {
    const socket = createConnection(socketOf(name))
    let reply = ''
    socket.on('error', () => reject(new Error('no picker is open: start one with `pnpm lab open`')))
    socket.on('data', (chunk) => {
      reply += chunk
    })
    socket.on('end', () => {
      if (reply) fulfil(JSON.parse(reply) as Reply)
      else reject(new Error('the picker closed without an answer'))
    })
    const located = command === 'shot' ? args.map((file) => resolve(file)) : args
    socket.end(JSON.stringify({ command, args: located }))
  })
}

/** Starts the background process and waits until its picker is up. */
export async function open(name: string, flags: string[]): Promise<Reply> {
  const path = socketOf(name)
  if (existsSync(path)) await ask(name, 'close').catch(() => rmSync(path, { force: true }))
  const cli = fileURLToPath(new URL('./cli.mts', import.meta.url))
  spawn(process.execPath, [cli, 'serve', ...flags], { detached: true, stdio: 'ignore' }).unref()
  for (let tries = 0; tries < 200 && !existsSync(path); tries++) await sleep(50)
  return ask(name, 'screen')
}

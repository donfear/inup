import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Picker, readPicker } from './picker.mts'
import { buildPreset, type Project } from './presets.mts'
import { type LabRegistry, type Network, startRegistry } from './registry.mts'
import { type ExitReport, LabTerminal } from './terminal.mts'
import { mirror } from './watch.mts'
import { counting, readInstructions } from './work.mts'

const REPOSITORY = fileURLToPath(new URL('../..', import.meta.url))
const PROBE = fileURLToPath(new URL('./probe.cjs', import.meta.url))
const SHUFFLED_DISK = fileURLToPath(new URL('../helpers/shuffled-disk.cjs', import.meta.url))
export const BUILT_CLI = join(REPOSITORY, 'dist', 'cli.js')

export interface LaunchOptions {
  preset: string
  network?: Network
  columns?: number
  rows?: number
  /** Flags for inup. */
  args?: string[]
  /** The cli.js to run: another build. Left out, the one of this checkout. */
  cli?: string
  /** Make the project a git repository with uncommitted changes, so inup asks before it starts. */
  dirty?: boolean
  /** The directory inup is started in, when it is not the project's root. */
  from?: string
  /** Exit code of the stand-in package managers. */
  installExit?: number
  /** Files to add to the project, or to replace. */
  files?: Record<string, string>
  env?: Record<string, string>
  /** Lets it load the native core, where the build has one. */
  native?: boolean
  /** The disk answers in another order for every number. */
  diskOrder?: number
  /** How long everything done with it may take. */
  limitMs?: number
}

export interface HeadlessResult {
  exitCode: number | null
  stdout: string
  stderr: string
  ms: number
  cpuMs: number | null
  memoryMb: number | null
  /** Whether inup took the native core. */
  isNative: boolean
  /** Only asked for with `count`, and null where nothing can count them. */
  instructions: number | null
}

/** Main-thread stretches during which nothing could be drawn and no key was handled. */
export interface Block {
  at: number
  ms: number
}

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun']

/** A build compared with itself differs in nothing, which reads as "no slower". */
export function checkTwoBuilds(one: string, other: string): void {
  const [a, b] = [one, other].map((file) => statSync(file))
  if (a.dev !== b.dev || a.ino !== b.ino) return
  throw new Error(`--against is the same file as the build it is compared with: ${other}`)
}

/** The ones that still have to be cleaned up, or null when the lab is stopping. */
let inUse: Set<LabApp> | null = new Set()

/** For Ctrl+C: ends everything that runs, deletes its folders, and lets nothing new start. */
export async function closeAll(): Promise<void> {
  const apps = [...(inUse ?? [])]
  inUse = null
  await Promise.all(apps.map((app) => app.close()))
}

/**
 * The built CLI in a throwaway project, with a home directory, a registry and package managers of
 * its own. Nothing it does reaches the network or the real home directory.
 */
export class LabApp {
  readonly project: Project
  readonly directory: string
  readonly registry: LabRegistry
  readonly options: LaunchOptions
  private build: string
  private terminalInUse: LabTerminal | null = null
  /** Requests of earlier starts. */
  private askedBefore = 0
  private readonly root: string

  private constructor(options: LaunchOptions, project: Project, registry: LabRegistry) {
    if (!inUse) throw new Error('the lab was stopped')
    inUse.add(this)
    this.options = options
    this.build = options.cli ?? BUILT_CLI
    this.project = project
    this.registry = registry
    // The real path, because inup prints it. Not tmpdir(): its name can belong to one person's
    // machine, and the screen ends up in public pull requests.
    this.root = realpathSync(mkdtempSync('/tmp/inup-lab-'))
    this.directory = join(this.root, 'project')
    for (const name of ['project', 'home', 'bin', 'tmp']) mkdirSync(join(this.root, name))

    const npmrc: Record<string, string> = project.publicRegistry
      ? {}
      : { '.npmrc': `registry=${registry.origin}/\n` }
    this.write({ ...npmrc, ...project.files, ...options.files })
    this.write(Object.fromEntries((project.output ?? []).map((path) => [path, ''])))
    for (const name of PACKAGE_MANAGERS) {
      const script = `#!/bin/sh\nprintf '%s\\t%s\\n' "${name} $*" "$PWD" >> "${join(this.root, 'installs')}"\nexit ${options.installExit ?? 0}\n`
      writeFileSync(join(this.root, 'bin', name), script)
      chmodSync(join(this.root, 'bin', name), 0o755)
    }
    if (options.dirty || project.git) this.git('init', '--quiet')
    if (project.git) {
      this.git('add', '--all')
      this.git('commit', '--quiet', '--message', 'lab')
    }
  }

  /** Without the settings, templates and hooks of whoever runs the lab. */
  private git(...args: string[]): void {
    const who = { NAME: 'lab', EMAIL: 'lab@example.test' }
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      ...{ GIT_AUTHOR_NAME: who.NAME, GIT_AUTHOR_EMAIL: who.EMAIL },
      ...{ GIT_COMMITTER_NAME: who.NAME, GIT_COMMITTER_EMAIL: who.EMAIL },
    }
    execFileSync('git', args, { cwd: this.directory, env })
  }

  private write(files: Record<string, string>): void {
    const made = new Set<string>()
    for (const [path, text] of Object.entries(files)) {
      const folder = dirname(join(this.directory, path))
      if (!made.has(folder)) mkdirSync(folder, { recursive: true })
      made.add(folder)
      writeFileSync(join(this.directory, path), text)
    }
  }

  /**
   * As before the first run, for this build or another one: an empty home and temporary folder, so
   * nothing is cached, and the project as it was written. The build has to be named: one that was
   * remembered from the call before would stand in for another one, unnoticed.
   */
  fresh(build: string): void {
    this.build = build
    for (const name of ['home', 'tmp']) {
      rmSync(join(this.root, name), { recursive: true, force: true })
      mkdirSync(join(this.root, name))
    }
    const written = { ...this.project.files, ...this.options.files }
    this.write(Object.fromEntries(this.changedFiles().map((path) => [path, written[path]])))
  }

  /** Sets the project up without starting the picker. */
  static async prepare(
    options: LaunchOptions,
    project = buildPreset(options.preset)
  ): Promise<LabApp> {
    return new LabApp(options, project, await startRegistry(project.packages, options.network))
  }

  /** Sets the project up and starts the picker in it. */
  static async launch(options: LaunchOptions): Promise<LabApp> {
    const app = await LabApp.prepare(options)
    try {
      app.start()
      return app
    } catch (error) {
      await app.close()
      throw error
    }
  }

  /** The cli.js that runs, by the file it is. */
  get cli(): string {
    return realpathSync(this.build)
  }

  private environment(): Record<string, string> {
    return {
      // Only what a terminal session has: CI variables would turn the picker off.
      PATH: [join(this.root, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
      HOME: join(this.root, 'home'),
      TMPDIR: join(this.root, 'tmp'),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: 'en_US.UTF-8',
      GIT_CONFIG_NOSYSTEM: '1',
      NODE_OPTIONS: [PROBE, ...(this.options.diskOrder ? [SHUFFLED_DISK] : [])]
        .map((file) => `--require=${JSON.stringify(file)}`)
        .join(' '),
      ...(this.options.diskOrder && { TEST_DISK_ORDER: String(this.options.diskOrder) }),
      INUP_LAB_CLI: this.cli,
      ...(this.options.native && { INUP_LAB_NATIVE: '1' }),
      INUP_LAB_ORIGIN: this.registry.origin,
      INUP_LAB_PROBE: join(this.root, 'probe.json'),
      INUP_LAB_OUTSIDE: join(this.root, 'outside'),
      ...this.options.env,
    }
  }

  /** Starts the picker, again if it has run before: the home directory and caches are kept. */
  start(args: string[] = this.options.args ?? []): LabTerminal {
    this.askedBefore = this.registry.requests.length
    this.terminalInUse = new LabTerminal({
      command: process.execPath,
      args: [this.cli, ...args],
      cwd: join(this.directory, this.options.from ?? ''),
      env: this.environment(),
      columns: this.options.columns ?? 120,
      rows: this.options.rows ?? 40,
    })
    mirror(this.terminalInUse, [this.options.preset, ...args].join(' '))
    return this.terminalInUse
  }

  get terminal(): LabTerminal {
    if (!this.terminalInUse) throw new Error('the picker has not been started')
    return this.terminalInUse
  }

  get started(): boolean {
    return this.terminalInUse !== null
  }

  get running(): boolean {
    return this.terminalInUse !== null && this.terminalInUse.exit === null
  }

  picker(): Picker {
    return readPicker(this.terminal.lines(), this.terminal.alternate)
  }

  /** Waits until every request has been answered and everything is on the screen. */
  async settle(): Promise<void> {
    const { registry, terminal } = this
    let answered: number
    do {
      answered = registry.requests.length
      await terminal.waitFor(() => terminal.exit !== null || registry.pending() === 0, 'answers')
      await terminal.idle()
      // An answer can lead to the next question.
    } while (!terminal.exit && (registry.pending() > 0 || registry.requests.length > answered))
  }

  /** Waits until the list shows everything, packages and audit, and has come to rest. */
  async loaded(timeoutMs = 60_000): Promise<void> {
    const complete = () => {
      const picker = this.picker()
      const audited =
        picker.audit === 'Audit off' ||
        this.registry.requests
          .slice(this.askedBefore)
          .some((request) => request.path.endsWith('/advisories/bulk'))
      return picker.view === 'list' && !picker.loading && picker.total !== null && audited
    }
    do {
      await this.terminal.waitFor(complete, 'the list to finish loading', timeoutMs)
      await this.settle()
    } while (!complete())
  }

  /** Runs inup without a terminal, as a script does. `count` asks for its instructions. */
  headless(args: string[], { count = false } = {}): Promise<HeadlessResult> {
    const report = join(this.root, 'instructions')
    const probe = join(this.root, 'probe.json')
    for (const file of [report, probe]) rmSync(file, { force: true })
    const inup = [process.execPath, this.cli, ...args]
    const [command, ...rest] = count ? counting(report, inup) : inup
    const started = performance.now()
    const child = spawn(command, rest, {
      cwd: join(this.directory, this.options.from ?? ''),
      env: this.environment(),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
      killSignal: 'SIGKILL',
    })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', (chunk) => {
      output.stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      output.stderr += chunk
    })
    return new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (exitCode) => {
        const ms = performance.now() - started
        const { cpuMs = null, memoryMb = null, isNative = false } = this.probed()
        resolve({
          ...{ exitCode, ...output, ms, cpuMs, memoryMb, isNative },
          instructions: count ? readInstructions(report) : null,
        })
      })
    })
  }

  /** A project file as it is now. */
  read(path: string): string {
    return readFileSync(join(this.directory, path), 'utf8')
  }

  /** The project files that are not as the preset wrote them. */
  changedFiles(): string[] {
    const written = { ...this.project.files, ...this.options.files }
    return Object.keys(written).filter((path) => this.read(path) !== written[path])
  }

  /** The package manager commands inup ran, and where. */
  installs(): { command: string; directory: string }[] {
    const log = join(this.root, 'installs')
    if (!existsSync(log)) return []
    const lines = readFileSync(log, 'utf8').trim().split('\n')
    return lines.map((line) => {
      const [command, directory] = line.split('\t')
      return { command, directory }
    })
  }

  /** What probe.cjs wrote down, once the program has ended. */
  private probed(): {
    blocked?: Block[]
    cpuMs?: number
    memoryMb?: number
    isNative?: boolean
    startOrder?: string[]
  } {
    const file = join(this.root, 'probe.json')
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  }

  blocks(): Block[] {
    return this.probed().blocked ?? []
  }

  /** `lookup`, `screen` and `check` (for a newer inup), in the order this start began them. */
  startOrder(): string[] {
    return this.probed().startOrder ?? []
  }

  /** Hosts inup tried to reach past the lab. */
  outside(): string[] {
    const log = join(this.root, 'outside')
    return existsSync(log) ? [...new Set(readFileSync(log, 'utf8').trim().split('\n'))] : []
  }

  /** Quits with `q`, or waits for a program that is already ending. */
  async quit(): Promise<ExitReport> {
    // In a box or the search, q does not quit. Esc leaves both, and the search box empties too.
    if (this.running && (this.picker().view === 'modal' || this.picker().search !== null)) {
      await this.terminal.press('esc')
    }
    if (!this.terminal.exit) this.terminal.send('q')
    return this.terminal.ended(10_000)
  }

  async close(): Promise<void> {
    inUse?.delete(this)
    await this.terminalInUse?.close()
    await this.registry.close()
    rmSync(this.root, { recursive: true, force: true })
  }
}

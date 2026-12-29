import { type StdioOptions, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import chalk from 'chalk'
import type { PackageUpgradeChoice } from '../../shared/types'
import type { PackageUpgrader } from './upgrader'

export interface VerifyOptions {
  /** The command the upgrades must keep passing, usually the tests (`npm test`). */
  command: string
  /** Where the command runs. */
  cwd: string
  /** Log to stderr and send the command's stdout there too, keeping stdout for `--json`. */
  quiet?: boolean
  /**
   * Keep what the command prints to ourselves, and show the end of it only when it fails: a
   * passing test suite can be thousands of lines, and an agent reads and pays for all of them.
   */
  captureOutput?: boolean
}

/** How much of each stream of a failed command is shown when its output is captured. */
const OUTPUT_TAIL_CHARS = 1500

export interface VerifyResult {
  /** Packages upgraded with the command still passing. */
  kept: string[]
  /** Packages whose upgrade failed the command (or its install), put back as they were. */
  reverted: string[]
  /** Those of the reverted whose install failed, so the command never ran with them. */
  installFailed: string[]
  /** The choices of the kept packages that were written. */
  written: PackageUpgradeChoice[]
}

/** What was written, or what kept it from staying. */
type Attempt = { written: PackageUpgradeChoice[] } | { failed: 'install' | 'command' }

/** Each file an upgrade can write, with its contents before it (null: it did not exist). */
type Snapshot = Map<string, Buffer | null>

/**
 * `--verify <command>`, or `verify` in the config file: upgrade, then run the command. When it fails,
 * put everything back and retry one package at a time, keeping each upgrade the command passes
 * with and reverting the rest. Refuses to start when the command already fails, because it
 * couldn't tell an upgrade that breaks it from a check that was broken before.
 */
export class VerifiedUpgrade {
  private readonly command: string
  private readonly cwd: string
  private readonly stdio: StdioOptions
  private readonly log: (message: string) => void

  constructor(
    private readonly upgrader: PackageUpgrader,
    { command, cwd, quiet = false, captureOutput = false }: VerifyOptions
  ) {
    this.command = command
    this.cwd = cwd
    // As for the install: in quiet mode the command's stdout goes to stderr.
    this.stdio = quiet ? ['inherit', 2, 'inherit'] : 'inherit'
    if (captureOutput) this.stdio = ['inherit', 'pipe', 'pipe']
    this.log = quiet ? (message) => console.error(message) : (message) => console.log(message)
  }

  async run(choices: PackageUpgradeChoice[]): Promise<VerifyResult> {
    // Settles what is installed where, before the command can leave a lockfile somewhere.
    this.upgrader.filesWrittenBy(choices)
    if (!this.passes('before upgrading')) {
      throw new Error(
        `\`${this.command}\` fails before upgrading anything, so inup can't tell which upgrade breaks it. Make it pass first, or skip it with --no-verify.`
      )
    }

    const byName = groupByName(choices)
    const names = [...byName.keys()]
    const all = await this.tryUpgrade(choices, 'with every upgrade')
    if ('written' in all) {
      return this.report({ kept: names, reverted: [], installFailed: [], ...all })
    }
    // With a single package, the round that just failed was already its own.
    if (byName.size === 1) {
      const installFailed = all.failed === 'install' ? names : []
      return this.report({ kept: [], reverted: names, installFailed, written: [] })
    }

    this.log(chalk.yellow('\nRetrying one package at a time to find the upgrades that break it.'))
    const result: VerifyResult = { kept: [], reverted: [], installFailed: [], written: [] }
    for (const [name, group] of byName) {
      const attempt = await this.tryUpgrade(group, `with ${name} upgraded`)
      if ('written' in attempt) {
        result.kept.push(name)
        result.written.push(...attempt.written)
      } else {
        result.reverted.push(name)
        if (attempt.failed === 'install') result.installFailed.push(name)
      }
    }
    return this.report(result)
  }

  /** Upgrade and run the command. When either fails, the files are put back and installed again. */
  private async tryUpgrade(choices: PackageUpgradeChoice[], label: string): Promise<Attempt> {
    const before = this.snapshot(choices)
    let failed: 'install' | 'command' = 'command'
    try {
      const written = await this.upgrader.upgradePackages(choices)
      if (this.passes(label)) return { written }
    } catch (error) {
      failed = 'install'
      this.log(chalk.yellow(`Upgrade failed ${label}: ${(error as Error).message}`))
    }
    this.restore(before)
    try {
      await this.upgrader.reinstall(choices)
    } finally {
      // That install creates a lockfile where there was none.
      this.restore(before)
    }
    return { failed }
  }

  private passes(label: string): boolean {
    this.log(chalk.cyan(`\n🧪 Running ${this.command} ${label}...\n`))
    const { status, stdout, stderr } = spawnSync(this.command, {
      cwd: this.cwd,
      stdio: this.stdio,
      shell: true,
      encoding: 'utf-8',
      // Past the default of 1 MB, spawnSync kills the command: a pass would look like a failure.
      maxBuffer: Number.POSITIVE_INFINITY,
    })
    if (status === 0) return true
    // Both are null unless captured.
    for (const output of [stdout, stderr]) {
      const text = stripVTControlCharacters(output ?? '').trim()
      if (text)
        this.log(text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text)
    }
    return false
  }

  private snapshot(choices: PackageUpgradeChoice[]): Snapshot {
    return new Map(
      this.upgrader
        .filesWrittenBy(choices)
        .map((file) => [file, existsSync(file) ? readFileSync(file) : null])
    )
  }

  private restore(snapshot: Snapshot): void {
    for (const [file, content] of snapshot) {
      if (content === null) rmSync(file, { force: true })
      else writeFileSync(file, content)
    }
  }

  private report(result: VerifyResult): VerifyResult {
    const { kept, reverted, installFailed } = result
    const names = (list: string[]) => (list.length > 0 ? `: ${list.join(', ')}` : '')
    this.log(
      chalk.green(`\n✅ Kept ${kept.length} upgrade(s) that pass \`${this.command}\`${names(kept)}`)
    )
    const failing = reverted.filter((name) => !installFailed.includes(name))
    if (failing.length > 0) {
      this.log(chalk.yellow(`↩️  Reverted ${failing.length} that fail it${names(failing)}`))
    }
    if (installFailed.length > 0) {
      this.log(
        chalk.yellow(
          `↩️  Reverted ${installFailed.length} that can't be installed${names(installFailed)}`
        )
      )
    }
    return result
  }
}

/** The choices per package: one package is kept or reverted in every manifest that declares it. */
function groupByName(choices: PackageUpgradeChoice[]): Map<string, PackageUpgradeChoice[]> {
  const groups = new Map<string, PackageUpgradeChoice[]>()
  for (const choice of choices) {
    const group = groups.get(choice.name)
    if (group) group.push(choice)
    else groups.set(choice.name, [choice])
  }
  return groups
}

#!/usr/bin/env node

import { enableCompileCache } from 'node:module'
import { basename, join, resolve } from 'node:path'
import chalk from 'chalk'
import { Command, Option } from 'commander'
import type { ApplyTarget } from './features/headless'
import {
  findConfigFilesIn,
  findProjectConfigDir,
  INIT_CONFIG_FILENAME,
  type InupProjectConfig,
  isValidConcurrency,
  isValidMinimumReleaseAge,
  loadProjectConfig,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  POOL_CONNECTIONS,
  writeInitConfig,
} from './shared/config'
import { debugLog, enableDebugLogging } from './shared/debug-logger'
import { type GitWorkingTreeState, getGitWorkingTreeState } from './shared/git'
import { PACKAGE_MANAGER_NAMES, PackageManagerDetector } from './shared/package-manager'
import { checkForUpdateAsync, type VersionCheckResult } from './shared/registry/version-checker'
import { readInstallReleaseAge, readPackageManagerReleaseAge } from './shared/release-age-config'
import { applyColorSetting, isInteractiveTerminal, TerminalInput } from './shared/terminal'
import type { PackageManager, UpgradeOptions } from './shared/types'

// Reuse V8's compiled bytecode across invocations (Node ≥ 22.1; a no-op where
// unsupported or disabled). Measured ~25 ms off every start. The published bin's
// launcher (scripts/build-cli.mjs) turns it on before the bundle compiles; this
// call covers tsc's unbundled cli.js.
if (typeof enableCompileCache === 'function') {
  try {
    enableCompileCache()
  } catch {
    /* best-effort */
  }
}

export const program = new Command()

export interface CliOptions {
  /** Positional `inup <packages…>`: names or globs to limit the run to. */
  packages?: string[]
  dir: string
  exclude: string
  ignore: string
  maxDepth: string
  packageManager?: PackageManager
  init?: boolean
  debug?: boolean
  color?: boolean
  saveExact?: boolean
  json?: boolean
  check?: boolean
  apply?: boolean
  target?: ApplyTarget
  concurrency?: string
  native?: boolean
  audit?: boolean
  minimumReleaseAge?: string
  verify?: string | false // false: --no-verify
  global?: boolean
  changelog?: boolean
  agent?: boolean
}

/** A comma-separated flag value as a list, trimmed and without empty entries. */
function splitList(value: string | undefined): string[] {
  return value
    ? value
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
    : []
}

/**
 * `--init`: write a fully commented starter config to <cwd>/inup.config.jsonc.
 * When config files already exist in that directory, ask before replacing them, naming
 * each one that would be deleted; without a terminal on both ends there is no way to
 * confirm, so refuse instead of clobbering.
 */
async function runInit(cwd: string): Promise<void> {
  const existing = findConfigFilesIn(cwd)

  if (existing.length > 0) {
    if (!isInteractiveTerminal()) {
      console.error(chalk.red(`Config already exists: ${existing.join(', ')}`))
      console.error(chalk.yellow('Refusing to replace it without confirmation. Delete it first,'))
      console.error(chalk.yellow('or run `inup --init` in an interactive terminal to confirm.'))
      process.exit(2)
    }
    const target = join(cwd, INIT_CONFIG_FILENAME)
    const deleted = existing.filter((path) => path !== target).map((path) => basename(path))
    const question =
      deleted.length > 0
        ? `Write a fresh ${INIT_CONFIG_FILENAME} and delete ${deleted.join(', ')}?`
        : `Overwrite ${INIT_CONFIG_FILENAME} with a fresh template?`
    const confirmed = await TerminalInput.promptForImmediateConfirmation(
      `${chalk.yellow('Config already exists in')} ${cwd}. ${question} ${chalk.dim('[y/N]')} `,
      false
    )
    if (!confirmed) {
      console.log(chalk.yellow('Kept the existing config.'))
      return
    }
  }

  let written: ReturnType<typeof writeInitConfig>
  try {
    written = writeInitConfig(cwd)
  } catch (error) {
    console.error(chalk.red((error as Error).message))
    process.exit(2)
  }
  console.log(`${chalk.green('Created')} ${written.path}`)
  for (const path of written.removed) console.log(`${chalk.yellow('Deleted')} ${path}`)
  console.log(
    chalk.dim('Every field is documented inline, and editors that read "$schema" autocomplete it.')
  )
}

/**
 * The project config, or exit 2 (error) when the nearest config file can't be parsed. Never
 * falls back to defaults or a parent config: the broken file may be the one turning the
 * cooldown on, and running without it would look exactly like a normal run.
 */
function loadProjectConfigOrExit(cwd: string) {
  try {
    return loadProjectConfig(cwd)
  } catch (error) {
    console.error(chalk.red((error as Error).message))
    process.exit(2)
  }
}

/**
 * The release-age cooldown for this run: flag > inup's config file > the package manager's own
 * setting, so a project that already asks pnpm, Yarn, npm or Bun for one gets it here too. Whatever
 * inup offered past it, the install would refuse. An explicit 0 in either of the first two turns
 * it off.
 */
function resolveReleaseAge(
  flag: number | undefined,
  config: InupProjectConfig,
  packageManager: () => PackageManager,
  projectDir: string | null
): Pick<
  UpgradeOptions,
  | 'minimumReleaseAge'
  | 'minimumReleaseAgeExclude'
  | 'minimumReleaseAgeSource'
  | 'minimumReleaseAgeExcludeSetting'
  | 'installReleaseAge'
> {
  const exclude = config.minimumReleaseAgeExclude
  const own = flag ?? config.minimumReleaseAge
  if (own !== undefined) {
    return {
      minimumReleaseAge: own,
      minimumReleaseAgeExclude: exclude,
      minimumReleaseAgeSource:
        flag === undefined ? 'the inup config file' : '--minimum-release-age',
      installReleaseAge:
        (own > 0 && readInstallReleaseAge(packageManager(), projectDir)) || undefined,
    }
  }
  const native = readPackageManagerReleaseAge(packageManager(), projectDir)
  if (!native) return { minimumReleaseAge: 0, minimumReleaseAgeExclude: exclude }
  return {
    minimumReleaseAge: native.minutes,
    minimumReleaseAgeExclude: [...native.exclude, ...(exclude ?? [])],
    minimumReleaseAgeSource: native.source,
    minimumReleaseAgeExcludeSetting: native.excludeSetting,
  }
}

/**
 * Asks before upgrading over local changes: false when the user declines. `gitState` is
 * already running when this is called.
 */
async function confirmDirtyTree(gitState: Promise<GitWorkingTreeState>): Promise<boolean> {
  const { isRepo, isDirty } = await gitState
  if (!isRepo || !isDirty) return true
  const shouldProceed = await TerminalInput.promptForImmediateConfirmation(
    `${chalk.yellow('Warning:')} dirty working tree. Proceed anyway? ${chalk.dim('[y/N]')} `,
    false
  )
  if (!shouldProceed) console.log(chalk.yellow('Upgrade cancelled.'))
  return shouldProceed
}

export async function runCli(options: CliOptions): Promise<void> {
  // Resolve colored-output intent before anything renders.
  applyColorSetting(options.color)

  const cwd = resolve(options.dir)

  if (options.init) {
    await runInit(cwd)
    return
  }

  if (options.debug) {
    enableDebugLogging()
  }

  // Headless when stdin or stdout is not a terminal, in CI, or when a non-interactive flag is set.
  // The TUI only renders in interactive mode; everything else routes through the headless path
  // (read-only, unless --apply).
  const interactive =
    isInteractiveTerminal() && !options.json && !options.agent && !options.check && !options.apply

  // Validate --minimum-release-age the same way. Undefined means "defer to the config file"; an
  // explicit 0 means "disable the configured cooldown for this run", so presence is what
  // counts, not truthiness. Number() rather than parseInt: parseInt('7.5') is 7, and a
  // security control must reject input it cannot honor instead of quietly rounding it.
  let cliMinimumReleaseAge: number | undefined
  if (options.minimumReleaseAge !== undefined) {
    cliMinimumReleaseAge = Number(options.minimumReleaseAge)
    if (
      options.minimumReleaseAge.trim() === '' ||
      !isValidMinimumReleaseAge(cliMinimumReleaseAge)
    ) {
      console.error(chalk.red(`Invalid minimum release age: ${options.minimumReleaseAge}`))
      console.error(
        chalk.yellow('Expected a non-negative number of minutes, e.g. --minimum-release-age 10080')
      )
      process.exit(2)
    }
  }

  // --verify checks the upgrades inup makes, so it needs a run that makes some.
  if (typeof options.verify === 'string') {
    if (options.global) {
      console.error(chalk.red("--verify doesn't work with -g: global installs can't be put back."))
      process.exit(2)
    }
    if (!interactive && !options.apply) {
      console.error(chalk.red('--verify checks upgrades: use it in the picker or with --apply.'))
      process.exit(2)
    }
  }

  // --changelog puts release notes in a report, and one for every outdated package in a repo would
  // be a book: it wants the packages by name (or `'*'`, for whoever does want them all).
  if (options.changelog) {
    if (!options.json && !options.agent) {
      console.error(
        chalk.red('--changelog adds release notes to a report: use it with --agent or --json.')
      )
      process.exit(2)
    }
    if (splitList(options.packages?.join()).length === 0) {
      console.error(chalk.red('--changelog needs to know which: name the packages to read about,'))
      console.error(chalk.yellow('for example: inup vite react --agent --changelog'))
      process.exit(2)
    }
  }

  // Load project config from the config file. Before the dirty-tree prompt, so a broken config fails
  // the run before it asks anything.
  const projectConfig = loadProjectConfigOrExit(cwd)

  // The dirty-tree check starts here, but only the picker waits for it: the runner starts its
  // scan first, so packages load while git looks at the tree and while the prompt waits for an
  // answer. Interactive only: the prompt would hang without a TTY, and headless is read-only.
  // Global packages live outside any repository, so there is no tree to check.
  const gitState = interactive && !options.global ? getGitWorkingTreeState(cwd) : undefined

  // Kept apart from --exclude: the config's patterns are paths from the config file, which may sit
  // above the directory inup runs in.
  const configExclude = projectConfig.exclude?.length
    ? { dir: findProjectConfigDir(cwd) ?? cwd, patterns: projectConfig.exclude }
    : undefined

  // Merge CLI ignore patterns with config (CLI takes precedence / adds to config)
  const ignorePackages = [
    ...new Set([...splitList(options.ignore), ...(projectConfig.ignore || [])]),
  ]

  // The packages to check: `inup react eslint-*` (or `inup react,react-dom`, like --ignore), else
  // `only` in the config file. Named packages replace the configured list instead of adding to it, so
  // `inup '*'` checks everything once. The config belongs to the project, so -g leaves it out.
  const namedPackages = (options.packages ?? []).flatMap(splitList)
  const configuredPackages = options.global ? [] : (projectConfig.only ?? []).flatMap(splitList)
  const patterns = [...new Set(namedPackages.length > 0 ? namedPackages : configuredPackages)]
  // `*` matches every package, so it is no filter at all.
  const onlyPackages = patterns.includes('*') ? [] : patterns

  const maxDepth = Number.parseInt(options.maxDepth, 10)
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    console.error(chalk.red(`Invalid max depth: ${options.maxDepth}`))
    console.error(chalk.yellow('Expected a non-negative integer, for example: --max-depth 10'))
    process.exit(2)
  }

  let concurrency: number | undefined
  if (options.concurrency !== undefined) {
    const parsed = Number(options.concurrency)
    if (!isValidConcurrency(parsed)) {
      console.error(chalk.red(`Invalid concurrency: ${options.concurrency}`))
      console.error(
        chalk.yellow(
          `Expected an integer between 1 and ${POOL_CONNECTIONS}, for example: --concurrency 4`
        )
      )
      process.exit(2)
    }
    concurrency = parsed
  }

  // Native core: flag (--native / --no-native) > the config file > on. Headless runs left on the default
  // only use a core an earlier run cached: a download would hold CI and --json runs open until it
  // lands. Loaded only when on, so --no-native runs never touch it.
  const nativeChoice = options.native ?? projectConfig.native
  if (nativeChoice ?? true) {
    const { configureNativeCore } = await import('./shared/registry/rust-core')
    configureNativeCore({ enabled: true, download: interactive || nativeChoice === true })
  }

  // The command the upgrades must keep passing: flag > the config file, and --no-verify skips both. The
  // config belongs to the project, so -g leaves it out.
  const verify = options.global ? undefined : (options.verify ?? projectConfig.verify) || undefined

  // -g: list the global packages and scan a throwaway manifest that declares them. npm unless
  // --package-manager names another.
  let scanDir = cwd
  let packageManager = options.packageManager
  if (options.global) {
    packageManager ??= 'npm'
    const { listGlobalPackages, writeGlobalManifest } = await import('./shared/global-packages')
    try {
      scanDir = writeGlobalManifest(listGlobalPackages(packageManager))
    } catch (error) {
      console.error(chalk.red((error as Error).message))
      process.exit(2)
    }
  }

  const runnerOptions: UpgradeOptions = {
    cwd: scanDir,
    excludePatterns: splitList(options.exclude),
    configExclude,
    scanDirs: projectConfig.scanDirs,
    maxDepth,
    ignorePackages,
    onlyPackages,
    ignoreMajorPackages: projectConfig.ignoreMajor,
    packageManager,
    global: options.global,
    showPeerDependencyVulnerabilities: projectConfig.showPeerDependencyVulnerabilities ?? false,
    showOptionalDependencyVulnerabilities:
      projectConfig.showOptionalDependencyVulnerabilities ?? false,
    saveExact: options.saveExact ?? false,
    ...resolveReleaseAge(
      cliMinimumReleaseAge,
      projectConfig,
      () => PackageManagerDetector.resolve({ cwd, packageManager }, { quiet: true }).name,
      // Global installs answer to the user's own config, not to the directory inup runs in.
      options.global ? null : cwd
    ),
    // Pinned parallelism: flag > the config file; undefined lets the controller adapt.
    concurrency: concurrency ?? projectConfig.concurrency,
    // Commander sets false for --no-audit; a caller that builds CliOptions itself may omit it.
    audit: options.audit ?? true,
    verify,
  }

  // Non-interactive (piped / CI / --json / --check) routes to the read-only headless feature;
  // only the interactive path builds the full TUI runner. Each runner is imported
  // on its own path: the TUI graph (renderer, themes, changelog, wrap-ansi, …)
  // is most of what a --json run used to load at startup.
  if (!interactive) {
    const { HeadlessRunner } = await import('./features/headless')
    await new HeadlessRunner(runnerOptions).run({
      json: options.json,
      agent: options.agent,
      check: options.check,
      apply: options.apply,
      target: options.target,
      changelog: options.changelog,
    })
    return
  }

  const { UpgradeRunner } = await import('./index')
  let updateCheckPromise: Promise<VersionCheckResult | null> | undefined
  let showedRows!: () => void
  const rowsShown = new Promise<void>((resolve) => (showedRows = resolve))
  await new UpgradeRunner(runnerOptions).run(async () => {
    if (gitState && !(await confirmDirtyTree(gitState))) return false
    // Check for updates in the background (non-blocking) once the run goes ahead, so a declined
    // prompt exits at once instead of waiting on the request. Interactive only — keeps headless
    // stdout clean and avoids a lingering fetch handle in CI.
    // Loading fetch and TLS would hold up the lookups and the first rows, so it waits for those,
    // but not for more than a second: a run that is quit early waits for the answer at its end.
    const aSecond = new Promise<void>((resolve) => setTimeout(resolve, 1000).unref())
    updateCheckPromise = Promise.race([rowsShown, aSecond]).then(() =>
      checkForUpdateAsync(PACKAGE_NAME, PACKAGE_VERSION)
    )
    return true
  }, showedRows)
  // A run that ended without rows asks now.
  showedRows()

  // After the main flow completes, check if there's an update available
  const updateCheck = await updateCheckPromise
  if (updateCheck?.isOutdated) {
    const columns =
      process.stdout.columns && process.stdout.columns > 0 ? process.stdout.columns : 80
    const innerWidth = Math.max(40, Math.min(columns, 100) - 2) // chars between the │ borders
    const border = chalk.yellow
    const padTo = (visibleLength: number) => ' '.repeat(Math.max(0, innerWidth - visibleLength))

    const line1Plain = ` Update available! ${updateCheck.currentVersion} → ${updateCheck.latestVersion}`
    const line1 =
      ' ' +
      chalk.bold.yellow('Update available! ') +
      chalk.gray(updateCheck.currentVersion) +
      ' → ' +
      chalk.green(updateCheck.latestVersion)

    const line2Plain = ` Run: ${updateCheck.updateCommand}`
    const line2 = ` ${chalk.gray('Run: ')}${chalk.cyan(updateCheck.updateCommand)}`

    console.log('')
    console.log(border(`┌${'─'.repeat(innerWidth)}┐`))
    console.log(border('│') + line1 + padTo(line1Plain.length) + border('│'))
    console.log(border('│') + line2 + padTo(line2Plain.length) + border('│'))
    console.log(border(`└${'─'.repeat(innerWidth)}┘`))
    console.log('')
  }
}

program
  .name(PACKAGE_NAME)
  .description(
    'Interactive upgrade tool for package managers. Auto-detects and works with npm, yarn, pnpm, and bun.'
  )
  .version(PACKAGE_VERSION)
  .argument(
    '[packages...]',
    'only check these packages (names or glob patterns like @babel/*; default: all, or "only" in the config file)'
  )
  .option('-d, --dir <directory>', 'specify directory to run in', process.cwd())
  .option('-e, --exclude <patterns>', 'exclude paths matching regex patterns (comma-separated)', '')
  .option(
    '-i, --ignore <packages>',
    'ignore packages (comma-separated, supports glob patterns like @babel/*)'
  )
  .option('-g, --global', 'upgrade globally installed packages (npm, pnpm or bun)')
  .option('--max-depth <number>', 'maximum directory depth for package.json discovery', '10')
  .option(
    '--init',
    'create a commented inup.config.jsonc documenting every option (asks before replacing a config)'
  )
  .addOption(
    new Option('--package-manager <name>', 'manually specify package manager').choices(
      PACKAGE_MANAGER_NAMES
    )
  )
  .option(
    '--debug',
    'write verbose debug log to inup/inup-debug-YYYY-MM-DD.log in the system temp dir'
  )
  .option('--no-color', 'disable colored output (also respects NO_COLOR / FORCE_COLOR)')
  .option('--save-exact', 'write exact versions instead of preserving the range prefix (^/~)')
  .option(
    '--concurrency <n>',
    'pin registry-fetch parallelism (1-24) and disable adaptive ramping — for slow or metered connections'
  )
  .option(
    '--native',
    'use the native (Rust) registry core, on by default; downloads it on first use, even in headless runs'
  )
  .option('--no-native', 'use the TypeScript registry core for this run')
  .option('--no-audit', 'skip the vulnerability check (the picker still runs it when you press s)')
  .option('--json', 'print a machine-readable JSON report and exit (non-interactive, read-only)')
  .addOption(
    new Option(
      '--agent',
      'print a short Markdown report for AI agents, with the commands to run next, and exit (read-only; with --apply: what was written)'
    ).conflicts('json')
  )
  .option(
    '--changelog',
    'with --agent or --json: add the release notes between the declared and the latest version of the packages named'
  )
  .option(
    '-c, --check',
    'exit non-zero if updates exist or a security fix is held back, without writing (for CI; read-only)'
  )
  .option(
    '--apply',
    'non-interactively write upgrades to package.json and run install (honors config file ignore/exclude)'
  )
  .option(
    '--minimum-release-age <minutes>',
    'only offer versions published at least this many minutes ago (supply-chain cooldown; also via the config file)'
  )
  .option(
    '--verify <command>',
    'run this command (e.g. "npm test") after upgrading and revert each upgrade it fails with (also via the config file)'
  )
  .option('--no-verify', 'skip the verify command set in the config file for this run')
  // No commander default: HeadlessRunner owns the 'minor' default for an absent target.
  .addOption(
    new Option(
      '--target <level>',
      'with --apply: how far to bump — minor (in-range: ^1.2.3 → 1.x, ^0.2.3 → 0.2.x, ~1.2.3 → 1.2.x, exact versions as with ^) | patch (same major.minor only) | latest (default: minor)'
    ).choices(['minor', 'patch', 'latest'] satisfies ApplyTarget[])
  )
  .addHelpText(
    'after',
    `
Examples:
  $ inup                                 pick upgrades interactively
  $ inup react "@babel/*"                look at these packages only
  $ inup --check                         fail when updates exist, for CI
  $ inup --apply --verify "npm test"     upgrade in range, put back what the tests fail with

Exit codes: 0 done, 1 updates exist or a security fix is held back (with --check), 2 error.

AI agents: \`inup --agent\` prints a short report with the commands to run next.
Guide: https://github.com/donfear/inup/blob/main/docs/guide/agents.md`
  )
  // Exit codes: 0 ok, 1 updates exist or a security fix is held back (--check), 2 error. Commander
  // exits 1 on a usage error, which --check would read as that; --help and --version keep their 0.
  .exitOverride((error) => process.exit(error.exitCode === 0 ? 0 : 2))
  .action(async (packages: string[], options: CliOptions) => {
    try {
      await runCli({ ...options, packages })
    } catch (error) {
      // Such as a package.json that can't be read. The stack is for the debug log.
      debugLog.error('cli', 'the run failed', error)
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`))
      process.exit(2)
    }
  })

// Handle uncaught errors gracefully
process.on('uncaughtException', (error) => {
  console.error(chalk.red('Uncaught Exception:'), error.message)
  process.exit(2)
})

process.on('unhandledRejection', (reason) => {
  console.error(chalk.red('Unhandled Rejection:'), reason)
  process.exit(2)
})

// Cancelled runs exit 128 + signal number, as a shell reports them, so `inup && git commit …`
// stops. The notice goes to stderr to keep `--json` stdout a pure document.
process.on('SIGINT', () => {
  console.error(chalk.yellow('\n\nOperation cancelled by user.'))
  process.exit(130)
})

process.on('SIGTERM', () => {
  console.error(chalk.yellow('\n\nOperation cancelled.'))
  process.exit(143)
})

if (require.main === module) {
  program.parse()
}

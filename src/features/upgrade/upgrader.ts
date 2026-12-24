import { type StdioOptions, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import chalk from 'chalk'
import { createSpinner } from 'nanospinner'
import { executeCommand } from '../../shared/exec'
import {
  detectJsonFormat,
  findWorkspaceRoot,
  stringifyWithFormat,
  stripBom,
  writeFileAtomic,
} from '../../shared/fs'
import { globalAddCommand } from '../../shared/global-packages'
import { writeCatalogUpdates } from '../../shared/pnpm-catalogs'
import type {
  DependencyType,
  PackageJson,
  PackageManagerInfo,
  PackageUpgradeChoice,
} from '../../shared/types'

/** A choice known to target a pnpm catalog entry (its `catalog` is always set). */
type CatalogUpgradeChoice = PackageUpgradeChoice & { catalog: string }

export interface PackageUpgraderOptions {
  /**
   * Keep stdout clean: route this class's own progress logs to stderr, and send the install
   * child's stdout to stderr too. Used by `--apply --json` so the JSON document on stdout is the
   * only thing there. The install child uses `stdio: 'inherit'`, so its stdout bypasses any
   * `process.stdout.write` shim — the only reliable fix is to redirect the fd at spawn time.
   */
  quiet?: boolean
  /** `inup -g`: install the chosen versions globally instead of writing a package.json. */
  global?: boolean
}

export class PackageUpgrader {
  private packageManager: PackageManagerInfo
  private quiet: boolean
  private global: boolean
  /** When quiet, send our own progress to stderr so stdout stays reserved for the JSON document. */
  private log: (message?: unknown) => void

  constructor(packageManager: PackageManagerInfo, options?: PackageUpgraderOptions) {
    this.packageManager = packageManager
    this.quiet = options?.quiet ?? false
    this.global = options?.global ?? false
    this.log = this.quiet ? (msg) => console.error(msg) : (msg) => console.log(msg)
  }

  /**
   * Write the choices and install. Returns the ones that were written: a file or catalog entry
   * that is gone by now is skipped with a warning.
   */
  public async upgradePackages(choices: PackageUpgradeChoice[]): Promise<PackageUpgradeChoice[]> {
    if (choices.length === 0) {
      this.log(chalk.yellow('No packages to upgrade.'))
      return []
    }

    if (this.global) {
      await this.installGlobally(choices)
      return choices
    }

    // Catalog entries live in pnpm-workspace.yaml, not a package.json — they
    // take the YAML write path below. The type predicate narrows the catalog
    // group so downstream code sees `catalog` as a required string.
    const catalogChoices = choices.filter(
      (choice): choice is CatalogUpgradeChoice => choice.catalog !== undefined
    )
    const fileChoices = choices.filter((choice) => choice.catalog === undefined)
    const skipped = new Set<PackageUpgradeChoice>()

    // Group choices by package.json path, then dependency type
    for (const [packageJsonPath, byType] of this.groupChoicesByFileAndType(fileChoices)) {
      // groupChoicesByFileAndType only creates a group once it has a member,
      // so choiceList is always non-empty here.
      for (const [type, choiceList] of byType) {
        this.log(`Processing ${type} in ${packageJsonPath}`)
        if (await this.upgradeChoiceGroup(choiceList, packageJsonPath, type)) continue
        for (const choice of choiceList) skipped.add(choice)
      }
    }

    for (const choice of await this.upgradeCatalogChoices(catalogChoices)) skipped.add(choice)

    // Install before claiming success: if it fails, the lockfile no longer matches the manifests.
    await this.runInstall(choices)

    // Count unique packages upgraded
    const written = choices.filter((choice) => !skipped.has(choice))
    const upgraded = new Set(written.map((choice) => choice.name)).size
    if (upgraded > 0) {
      this.log(chalk.green(`\n✅ Successfully upgraded ${upgraded} package(s)!`))
    }
    return written
  }

  /** Every file upgrading the choices can write: the manifests and each install's lockfile. */
  public filesWrittenBy(choices: PackageUpgradeChoice[]): string[] {
    const lockfiles = this.findInstallDirs(choices).map((dir) =>
      join(dir, this.packageManager.lockFile)
    )
    return [...new Set([...choices.map((choice) => choice.packageJsonPath), ...lockfiles])]
  }

  /** Install again after the files the choices wrote were put back. */
  public async reinstall(choices: PackageUpgradeChoice[]): Promise<void> {
    await this.runInstall(choices)
  }

  /** One global install of every chosen version: the listing it came from is no file to edit. */
  private async installGlobally(choices: PackageUpgradeChoice[]): Promise<void> {
    // targetVersion carries the range prefix it would be written with; a global install pins.
    const specs = choices.map(
      (choice) => `${choice.name}@${choice.targetVersion.replace(/^[\^~]/, '')}`
    )
    const command = globalAddCommand(this.packageManager.name, specs)
    const failure = this.installIn(dirname(choices[0].packageJsonPath), command)
    if (failure) throw new Error(`The global install did not finish (${failure}).`)
    this.log(chalk.green(`\n✅ Successfully upgraded ${specs.length} global package(s)!`))
  }

  private async runInstall(choices: PackageUpgradeChoice[]): Promise<void> {
    // We just rewrote package.json, so the install must be allowed to regenerate the lockfile.
    // pnpm/yarn default to frozen/immutable installs under CI; writeInstallCommand opts out.
    const installCommand =
      this.packageManager.writeInstallCommand ?? this.packageManager.installCommand

    // Keep going after a failure so every other project still gets its lockfile updated, then
    // fail once, naming each directory that still needs an install.
    const failures: string[] = []
    for (const installDir of this.findInstallDirs(choices)) {
      const failure = this.installIn(installDir, installCommand)
      if (failure) failures.push(`  ${installDir} (${failure})`)
    }

    if (failures.length > 0) {
      throw new Error(
        `Upgrades were written, but the install did not finish, so the lockfile is out of date. Run \`${installCommand}\` in:\n${failures.join('\n')}`
      )
    }
  }

  /**
   * One install per project the selection touched: the workspace root for workspace members,
   * else the manifest's own directory. A selection can span independent projects (separate
   * lockfiles, e.g. examples/ scanned from the repo root), and each needs its own install.
   * Manifests skipped as missing are left out — nothing was written there. Sorted so the order
   * doesn't depend on selection order.
   */
  private findInstallDirs(choices: PackageUpgradeChoice[]): string[] {
    const installDirs = new Set<string>()
    for (const manifestPath of new Set(choices.map((c) => c.packageJsonPath))) {
      if (!existsSync(manifestPath)) continue
      const manifestDir = dirname(manifestPath)
      installDirs.add(findWorkspaceRoot(manifestDir, this.packageManager.name) ?? manifestDir)
    }
    return [...installDirs].sort()
  }

  /** Run the install in one directory. Returns why it failed, or null when it succeeded. */
  private installIn(installDir: string, installCommand: string): string | null {
    this.log(chalk.cyan(`\n📦 Running ${installCommand} in ${installDir}...\n`))

    // In quiet mode, send the install child's stdout to *our* stderr (fd 2). The child uses
    // inherited fds, so its progress output bypasses any JS shim — redirecting at spawn time is
    // the only reliable way to keep stdout reserved for the --json document. stderr stays inherited.
    const stdio: StdioOptions = this.quiet ? ['inherit', 2, 'inherit'] : 'inherit'

    const result = spawnSync(installCommand, {
      cwd: installDir,
      stdio,
      shell: true,
    })

    if (result.error) return `${installCommand} could not start: ${result.error.message}`
    if (result.signal) return `${installCommand} terminated by signal ${result.signal}`
    if (result.status === 0) return null
    // The shell reports a missing package manager as "command not found" (127 from sh, 9009 from
    // cmd.exe). npm and bun pass a lifecycle script's 127 through too, so only blame the package
    // manager once it can't print its version. Probing here, not up front, keeps that extra
    // spawn off every install that works.
    if ((result.status === 127 || result.status === 9009) && !this.isInstalled(installDir)) {
      return `${this.packageManager.displayName} is not installed`
    }
    return `${installCommand} exited with code ${result.status}`
  }

  private isInstalled(cwd: string): boolean {
    try {
      executeCommand(`${this.packageManager.name} --version`, cwd)
      return true
    } catch {
      return false
    }
  }

  /**
   * Apply catalog upgrades by rewriting the referenced ranges inside
   * pnpm-workspace.yaml (comment- and format-preserving). One write per file. Returns the
   * choices that were not written, because the file or their entry in it is gone.
   */
  private async upgradeCatalogChoices(
    choices: CatalogUpgradeChoice[]
  ): Promise<CatalogUpgradeChoice[]> {
    const skipped: CatalogUpgradeChoice[] = []
    const choicesByFile = new Map<string, CatalogUpgradeChoice[]>()
    choices.forEach((choice) => {
      const group = choicesByFile.get(choice.packageJsonPath) ?? []
      group.push(choice)
      choicesByFile.set(choice.packageJsonPath, group)
    })

    for (const [workspaceFilePath, fileChoices] of choicesByFile) {
      if (!existsSync(workspaceFilePath)) {
        this.log(
          chalk.yellow(`⚠️  Skipping catalog entries in ${workspaceFilePath} - file not found`)
        )
        skipped.push(...fileChoices)
        continue
      }

      this.log(`Processing catalog entries in ${workspaceFilePath}`)
      const spinner = this.quiet
        ? null
        : createSpinner(`Upgrading catalog entries in ${workspaceFilePath}...`).start()

      try {
        const missing = writeCatalogUpdates(
          workspaceFilePath,
          fileChoices.map((choice) => ({
            catalog: choice.catalog,
            name: choice.name,
            range: choice.targetVersion,
          }))
        )
        const isMissing = (choice: CatalogUpgradeChoice) =>
          missing.some(({ catalog, name }) => catalog === choice.catalog && name === choice.name)
        const written = fileChoices.filter((choice) => !isMissing(choice))

        const message = `Upgraded ${written.length} catalog entr${
          written.length === 1 ? 'y' : 'ies'
        } in ${workspaceFilePath}`
        if (spinner) spinner.success({ text: message })
        else this.log(chalk.green(`✔ ${message}`))

        fileChoices.forEach((choice) => {
          const upgradeTypeColor = choice.upgradeType === 'range' ? chalk.yellow : chalk.red
          const catalogLabel =
            choice.catalog === 'default' ? 'catalog' : `catalog:${choice.catalog}`
          if (isMissing(choice)) {
            skipped.push(choice)
            this.log(
              chalk.yellow(
                `⚠️  Skipped ${choice.name} (${catalogLabel}) - no longer in ${workspaceFilePath}`
              )
            )
            return
          }
          this.log(
            `  ${chalk.green('✓')} ${chalk.cyan(choice.name)} (${catalogLabel}) → ${upgradeTypeColor(choice.targetVersion)}`
          )
        })
      } catch (error) {
        if (spinner)
          spinner.error({ text: `Failed to upgrade catalog entries in ${workspaceFilePath}` })
        else this.log(chalk.red(`✖ Failed to upgrade catalog entries in ${workspaceFilePath}`))
        console.error(chalk.red(`Error: ${error}`))
        throw error
      }
    }
    return skipped
  }

  private groupChoicesByFileAndType(
    choices: PackageUpgradeChoice[]
  ): Map<string, Map<DependencyType, PackageUpgradeChoice[]>> {
    const groups = new Map<string, Map<DependencyType, PackageUpgradeChoice[]>>()

    choices.forEach((choice) => {
      let byType = groups.get(choice.packageJsonPath)
      if (!byType) {
        byType = new Map()
        groups.set(choice.packageJsonPath, byType)
      }
      const group = byType.get(choice.dependencyType)
      if (group) group.push(choice)
      else byType.set(choice.dependencyType, [choice])
    })

    return groups
  }

  /** Write one dependency section of one manifest. False when the manifest is gone. */
  private async upgradeChoiceGroup(
    choices: PackageUpgradeChoice[],
    packageJsonPath: string,
    type: DependencyType
  ): Promise<boolean> {
    // Validate that package.json exists
    if (!existsSync(packageJsonPath)) {
      this.log(
        chalk.yellow(`⚠️  Skipping ${type} in ${packageJsonPath} - package.json file not found`)
      )
      return false
    }

    // dirname, not string replace: Windows paths use backslashes, so a '/package.json'
    // replace would silently no-op there and log the full file path instead of the dir.
    const packageDir = dirname(packageJsonPath)
    // The spinner animates on stdout; skip it in quiet mode so the --json document stays clean.
    const spinner = this.quiet
      ? null
      : createSpinner(`Upgrading ${type} in ${packageDir}...`).start()

    try {
      // Read the current package.json — keep the raw text so we can round-trip its formatting
      const rawContent = readFileSync(packageJsonPath, 'utf-8')
      const packageJson = JSON.parse(stripBom(rawContent)) as PackageJson

      // Range and latest upgrades write the same way; 'none' choices leave the entry alone.
      const upgrades = choices.filter((c) => c.upgradeType !== 'none')
      if (upgrades.length > 0) {
        const section = packageJson[type] ?? {}
        packageJson[type] = section
        upgrades.forEach((choice) => {
          section[choice.name] = choice.targetVersion
        })
      }

      // Write back the modified package.json, preserving the original indentation,
      // line-ending, and trailing-newline style. Skip the write entirely when nothing
      // actually changed. Atomic, so a failed write can't leave a truncated package.json.
      const format = detectJsonFormat(rawContent)
      const nextContent = stringifyWithFormat(packageJson, format)
      if (nextContent !== rawContent) {
        writeFileAtomic(packageJsonPath, nextContent)
      }

      if (spinner) spinner.success({ text: `Upgraded ${choices.length} ${type} in ${packageDir}` })
      else this.log(chalk.green(`✔ Upgraded ${choices.length} ${type} in ${packageDir}`))

      // Show which packages were upgraded
      choices.forEach((choice) => {
        const upgradeTypeColor = choice.upgradeType === 'range' ? chalk.yellow : chalk.red
        this.log(
          `  ${chalk.green('✓')} ${chalk.cyan(choice.name)} → ${upgradeTypeColor(choice.targetVersion)}`
        )
      })
      return true
    } catch (error) {
      if (spinner) spinner.error({ text: `Failed to upgrade ${type} in ${packageDir}` })
      else this.log(chalk.red(`✖ Failed to upgrade ${type} in ${packageDir}`))
      console.error(chalk.red(`Error: ${error}`))
      throw error
    }
  }
}

import { type StdioOptions, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import chalk from 'chalk'
import { createSpinner } from 'nanospinner'
import { executeCommand } from '../../shared/exec'
import { replaceDependencyVersions, writeFileAtomic } from '../../shared/fs'
import { globalAddCommand } from '../../shared/global-packages'
import { type InstallPlace, InstallPlaces } from '../../shared/install-places'
import { listNames } from '../../shared/list-names'
import { compareManifestPaths } from '../../shared/manifest-order'
import { lockFilesOf } from '../../shared/package-manager'
import { writeCatalogUpdates } from '../../shared/pnpm-catalogs'
import type { DependencyType, PackageManagerInfo, PackageUpgradeChoice } from '../../shared/types'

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
  /** The ones the scan went by. */
  places?: InstallPlaces
  /** The folder inup is started in, or the one that `--dir` names. */
  cwd?: string
}

export class PackageUpgrader {
  private packageManager: PackageManagerInfo
  private places: InstallPlaces
  /** Said once in a run, however often --verify installs again. */
  private readonly saidSkipped = new Set<InstallPlace>()
  private cwd: string
  private quiet: boolean
  private global: boolean
  /** When quiet, send our own progress to stderr so stdout stays reserved for the JSON document. */
  private log: (message?: unknown) => void

  constructor(packageManager: PackageManagerInfo, options?: PackageUpgraderOptions) {
    this.packageManager = packageManager
    this.cwd = options?.cwd ?? process.cwd()
    this.places = options?.places ?? new InstallPlaces(packageManager, { cwd: this.cwd })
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
        for (const choice of await this.upgradeChoiceGroup(choiceList, packageJsonPath, type)) {
          skipped.add(choice)
        }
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

  /**
   * Every file upgrading the choices can write: the manifests and each install's lockfile. Asked
   * before the run changes anything, it also settles what is installed where.
   */
  public filesWrittenBy(choices: PackageUpgradeChoice[]): string[] {
    const manifests = choices.map((choice) => choice.packageJsonPath)
    const lockfiles = manifests.filter(existsSync).flatMap((path) =>
      this.places.of(dirname(path)).flatMap(({ dir, packageManager, skipped }) => {
        if (skipped) return []
        // The one that a first install creates, and those that are there: in an older format, or, with
        // pnpm's `sharedWorkspaceLockfile: false`, next to each member.
        const present = [dir, dirname(path)]
          .flatMap((folder) => lockFilesOf(packageManager.name).map((file) => join(folder, file)))
          .filter(existsSync)
        return [join(dir, packageManager.lockFile), ...present]
      })
    )
    return [...new Set([...manifests, ...lockfiles.sort()])]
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
    const dir = dirname(choices[0].packageJsonPath)
    const failure = this.installIn(dir, command, this.packageManager)
    if (failure) throw new Error(`The global install did not finish (${failure}).`)
    this.log(chalk.green(`\n✅ Successfully upgraded ${specs.length} global package(s)!`))
  }

  private async runInstall(choices: PackageUpgradeChoice[]): Promise<void> {
    // Keep going after a failure so every other project still gets its lockfile updated, then
    // fail once, naming each directory that still needs an install.
    const failures = new Map<string, string[]>()
    const projects = this.findInstallPlaces(choices)
    for (const { command, cwd, packageManager, skipped } of projects.keys()) {
      if (skipped) continue
      // We just rewrote package.json, so this is the command that may regenerate the lockfile:
      // pnpm and Yarn default to frozen installs under CI.
      const failure = this.installIn(cwd, command, packageManager)
      if (!failure) continue
      failures.set(command, [...(failures.get(command) ?? []), `  ${cwd} (${failure})`])
    }
    this.saySkipped(projects)

    if (failures.size > 0) {
      const commands = Array.from(
        failures,
        ([command, dirs]) => `Run \`${command}\` in:\n${dirs.join('\n')}`
      )
      throw new Error(
        `Upgrades were written, but the install did not finish, so the lockfile is out of date. ${commands.join('\n')}`
      )
    }
  }

  /** Names the projects whose versions were written without an install. */
  private saySkipped(projects: Map<InstallPlace, string[]>): void {
    const neverInstalled: string[] = []
    const untold: string[] = []
    for (const [place, folders] of projects) {
      if (!place.skipped || this.saidSkipped.has(place)) continue
      this.saidSkipped.add(place)
      if (place.skipped === 'neverInstalled') neverInstalled.push(...folders)
      else if (place.skipped === 'membershipUnknown') untold.push(...folders)
      else {
        this.log(
          chalk.yellow(
            `\n⚠️  No install in ${place.dir}: no workspace lists it and it has no yarn.lock, so Yarn refuses to. To make it a project of its own, create an empty yarn.lock in it.`
          )
        )
      }
    }

    const listed = (dirs: string[]) => {
      const inOrder = [...dirs].sort(compareManifestPaths)
      return listNames(inOrder.map((dir) => relative(this.cwd, dir).replaceAll('\\', '/')))
    }
    const count = ({ length }: string[]) => `${length} project${length === 1 ? '' : 's'}`
    if (neverInstalled.length > 0) {
      const were = neverInstalled.length === 1 ? 'was' : 'were'
      this.log(
        chalk.yellow(
          `\nℹ️  Not installed: ${count(neverInstalled)} that ${were} never installed before (${listed(neverInstalled)})`
        )
      )
    }
    if (untold.length > 0) {
      this.log(
        chalk.yellow(
          `\nℹ️  Not installed: ${count(untold)} that the workspace doesn't seem to list (${listed(untold)}). Its lockfile doesn't name its projects: if one of these is part of it, run the install at the workspace's root.`
        )
      )
    }
  }

  /**
   * One install per project the selection touched, with the folders of the package.json files that
   * were written for it. A selection can span independent projects (separate lockfiles, e.g.
   * examples/ scanned from the repo root), and each needs its own install, with its own package
   * manager. Manifests skipped as missing are left out — nothing was written there. Sorted so the
   * order doesn't depend on selection order.
   */
  private findInstallPlaces(choices: PackageUpgradeChoice[]): Map<InstallPlace, string[]> {
    const manifests = choices.map((choice) => choice.packageJsonPath).filter(existsSync)
    const projects = new Map<InstallPlace, string[]>()
    for (const folder of [...new Set(manifests.map((path) => dirname(path)))].sort()) {
      for (const place of this.places.of(folder)) {
        projects.set(place, [...(projects.get(place) ?? []), folder])
      }
    }
    const byFolder = ([a]: [InstallPlace, string[]], [b]: [InstallPlace, string[]]) =>
      a.dir < b.dir ? -1 : 1
    return new Map([...projects].sort(byFolder))
  }

  /** Run the install in one directory. Returns why it failed, or null when it succeeded. */
  private installIn(
    installDir: string,
    installCommand: string,
    packageManager: PackageManagerInfo
  ): string | null {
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
    const isUnknownCommand = result.status === 127 || result.status === 9009
    if (isUnknownCommand && !this.isInstalled(packageManager, installDir)) {
      return `${packageManager.displayName} is not installed`
    }
    return `${installCommand} exited with code ${result.status}`
  }

  private isInstalled(packageManager: PackageManagerInfo, cwd: string): boolean {
    try {
      executeCommand(`${packageManager.name} --version`, cwd)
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

  /**
   * Write one dependency section of one package.json, changing only the versions. Returns the
   * choices that were not written, because the file or their entry in it is gone.
   */
  private async upgradeChoiceGroup(
    choices: PackageUpgradeChoice[],
    packageJsonPath: string,
    type: DependencyType
  ): Promise<PackageUpgradeChoice[]> {
    // Validate that package.json exists
    if (!existsSync(packageJsonPath)) {
      this.log(
        chalk.yellow(`⚠️  Skipping ${type} in ${packageJsonPath} - package.json file not found`)
      )
      return choices
    }

    // dirname, not string replace: Windows paths use backslashes, so a '/package.json'
    // replace would silently no-op there and log the full file path instead of the dir.
    const packageDir = dirname(packageJsonPath)
    // The spinner animates on stdout; skip it in quiet mode so the --json document stays clean.
    const spinner = this.quiet
      ? null
      : createSpinner(`Upgrading ${type} in ${packageDir}...`).start()

    try {
      const raw = readFileSync(packageJsonPath, 'utf-8')
      // Range and latest upgrades write the same way; 'none' choices leave the entry alone.
      const versions = new Map(
        choices
          .filter((choice) => choice.upgradeType !== 'none')
          .map((choice) => [choice.name, choice.targetVersion])
      )
      const { content, missing } = replaceDependencyVersions(raw, type, versions)
      // Atomic, so a failed write can't leave a truncated package.json.
      if (content !== raw) writeFileAtomic(packageJsonPath, content)

      const skipped = choices.filter((choice) => missing.includes(choice.name))
      const message = `Upgraded ${choices.length - skipped.length} ${type} in ${packageDir}`
      if (spinner) spinner.success({ text: message })
      else this.log(chalk.green(`✔ ${message}`))

      choices.forEach((choice) => {
        if (skipped.includes(choice)) {
          this.log(
            chalk.yellow(`⚠️  Skipped ${choice.name} (${type}) - no longer in ${packageJsonPath}`)
          )
          return
        }
        const upgradeTypeColor = choice.upgradeType === 'range' ? chalk.yellow : chalk.red
        this.log(
          `  ${chalk.green('✓')} ${chalk.cyan(choice.name)} → ${upgradeTypeColor(choice.targetVersion)}`
        )
      })
      return skipped
    } catch (error) {
      if (spinner) spinner.error({ text: `Failed to upgrade ${type} in ${packageDir}` })
      else this.log(chalk.red(`✖ Failed to upgrade ${type} in ${packageDir}`))
      console.error(chalk.red(`Error: ${error}`))
      throw error
    }
  }
}

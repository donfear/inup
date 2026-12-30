import { basename } from 'node:path'
import chalk from 'chalk'
import {
  auditKey,
  type CooldownNotice,
  cooldownNotice,
  describeCooldownNotices,
} from '../features/audit'
import { getPerformanceTracker } from '../features/debug'
import { type InteractiveSessionHandle, SelectionList, SortedReveal } from '../features/interactive'
import {
  PackageDetector,
  PackageUpgrader,
  uncheckedSummary,
  VerifiedUpgrade,
  type VerifyOptions,
} from '../features/upgrade'
import { countHeldPackages } from '../shared/cooldown'
import { notOfferedLines } from '../shared/offers'
import { PackageManagerDetector } from '../shared/package-manager'
import { ConsoleUtils, TerminalInput } from '../shared/terminal'
import type {
  PackageInfo,
  PackageLoadProgress,
  PackageManagerInfo,
  PackageUpgradeChoice,
  UpgradeOptions,
} from '../shared/types'
import { isBreakingUpgrade } from '../shared/versions'
import { InteractiveUI } from './interactive-ui'

/** How long the picker waits for the scan to send its lookups before it opens without them. */
const OPEN_PICKER_AFTER_MS = 150

/**
 * Main orchestrator for the inup upgrade process
 */
export class UpgradeRunner {
  private detector: PackageDetector
  private ui: InteractiveUI
  private upgrader: PackageUpgrader
  private packageManager: PackageManagerInfo
  private verify?: VerifyOptions
  private readonly global: boolean

  constructor(options?: UpgradeOptions) {
    this.packageManager = PackageManagerDetector.resolve(options)
    this.global = options?.global ?? false

    this.detector = new PackageDetector(options)
    this.ui = new InteractiveUI(this.packageManager, {
      showPeerDependencyVulnerabilities: options?.showPeerDependencyVulnerabilities ?? false,
      showOptionalDependencyVulnerabilities:
        options?.showOptionalDependencyVulnerabilities ?? false,
      // A global install has no range to keep: it gets exactly the version that was picked.
      saveExact: this.global || (options?.saveExact ?? false),
      audit: options?.audit ?? true,
      onlyPackages: options?.onlyPackages,
    })
    this.upgrader = new PackageUpgrader(this.packageManager, {
      global: options?.global,
      places: this.detector.installPlaces,
      cwd: options?.cwd,
    })
    if (options?.verify) {
      this.verify = { command: options.verify, cwd: options.cwd ?? process.cwd() }
    }
  }

  /**
   * Whether a configured cooldown is doing nothing because the registry returned no publish
   * times. The policy fails open on missing data, so without saying this the picker would look
   * identical whether the cooldown was satisfied or completely inert.
   */
  private isCooldownInert(): boolean {
    const cooldown = this.detector.getCooldownDiagnostics()
    return cooldown !== null && !cooldown.publishTimesAvailable
  }

  /**
   * @param confirmStart Awaited once the scan is running, before the picker opens (the CLI's
   *   dirty-tree check and prompt), so packages load meanwhile. Resolving false ends the run
   *   without opening the picker and aborts the scan.
   * @param onScreenDrawn Called one turn after the picker has drawn its first screen.
   */
  public async run(
    confirmStart?: () => Promise<boolean>,
    onScreenDrawn?: () => void
  ): Promise<void> {
    const scanController = new AbortController()
    let scanError: { error: unknown } | undefined
    const warnings: string[] = []
    const printWarnings = () => {
      for (const message of warnings.splice(0)) console.warn(chalk.yellow(message))
    }
    try {
      // Check prerequisites
      this.checkPrerequisites()

      const performanceTracker = getPerformanceTracker()
      performanceTracker.start()
      performanceTracker.setPackageManager(this.packageManager.name)

      const progress: PackageLoadProgress = {
        phase: 'discovering',
        resolved: 0,
        total: 0,
        failed: 0,
        isLoading: true,
      }
      const selection = new SelectionList()
      let session: InteractiveSessionHandle | undefined
      // Packages arrive once each, as their lookups finish; 'complete' installs
      // the detector's final list so post-selection steps never see a partial one.
      let latestPackages: PackageInfo[] = []
      let listedPackages = 0
      let failSelection: ((error: unknown) => void) | undefined
      // Lookups finish in any order; the list fills in from the top instead of jumping.
      const reveal = new SortedReveal<PackageInfo[]>((packages) => {
        this.ui.insertResolvedPackages(selection, packages.flat())
        listedPackages += packages.length
        session?.refresh()
      })
      // The run aborts the scan as it ends; rows still held then have no list to go to.
      scanController.signal.addEventListener('abort', () => reveal.dispose(), { once: true })

      // The UI holds a reference to `progress`, so updates must mutate it in
      // place — and copy EVERY field (a field-by-field copy silently dropped
      // slowNetwork once).
      const syncProgress = (next: PackageLoadProgress) => Object.assign(progress, next)

      // Settles once the scan has sent its lookups, or has ended or failed before that.
      let scanned!: () => void
      const scanStarted = new Promise<void>((resolve) => (scanned = resolve))

      // The scan starts before the picker opens, so packages load while confirmStart waits.
      // Until the picker attaches its session, events only update the state it will render.
      const streamPromise = this.detector.streamOutdatedPackages((event) => {
        if (event.type === 'warning') warnings.push(event.payload.message)
        if (event.type === 'status' || event.type === 'initial') {
          syncProgress(event.payload.progress)
          session?.refresh()
        }

        // Like the headless report: audit every declared version in one request that
        // overlaps the registry lookups, instead of batches of rows after they resolve.
        // The UI holds it until the picker opens, so declining the prompt sends nothing.
        if (event.type === 'initial') {
          // One turn later: a short list is only now handed to the registry.
          setImmediate(scanned)
          this.ui.prefetchSecurityAudit(event.payload.declaredVersions)
          reveal.expect(event.payload.currentVersions.keys())
        }

        if (event.type === 'package') {
          latestPackages.push(...event.payload.packageInfo)
          syncProgress(event.payload.progress)
          reveal.arrive(event.payload.packageName, event.payload.packageInfo)
          this.ui.setCooldownHeldCount(countHeldPackages(latestPackages, { hiddenOnly: true }))
          this.ui.setCooldownUnsupported(this.isCooldownInert())
          session?.refresh()
        }

        if (event.type === 'complete') {
          // Before the progress says loading is over, so the picker never sees it done but short.
          reveal.flush()
          latestPackages = event.payload.packages
          syncProgress(event.payload.progress)
          // The detector marks firstResult as packages resolve; this only lands for a
          // run that resolved none, so the phase is never missing from the perf log.
          performanceTracker.mark('firstResult')
          performanceTracker.mark('allLoaded')
          this.ui.setCooldownHeldCount(countHeldPackages(latestPackages, { hiddenOnly: true }))
          this.ui.setCooldownUnsupported(this.isCooldownInert())
          session?.refresh()
        }
      }, scanController.signal)

      streamPromise.then(scanned, scanned)
      streamPromise.catch((error) => {
        if (scanController.signal.aborted) return
        scanError = { error }
        session?.abort(error)
        failSelection?.(error)
      })

      // Declining returns through `finally`, which aborts the scan.
      if (confirmStart && !(await confirmStart())) return

      // The first screen takes the CPU for longer than sending the lookups does, so it comes after
      // them. What is typed meanwhile waits for the picker.
      const releaseKeys = TerminalInput.holdKeys()
      const openAnyway = setTimeout(scanned, OPEN_PICKER_AFTER_MS)
      await scanStarted
      clearTimeout(openAnyway)
      // A scan that has failed opens no picker to read the keys.
      if (scanError) await releaseKeys()

      const selectionPromise = new Promise<PackageUpgradeChoice[]>((resolve, reject) => {
        // A scan that failed while confirmStart waited is reported without opening the picker.
        if (scanError) {
          reject(scanError.error)
          return
        }
        failSelection = reject
        this.ui
          .selectPackagesToUpgradeProgressive(selection, progress, (handle) => {
            session = handle
          })
          .then(resolve)
          .catch(reject)
        setImmediate(() => onScreenDrawn?.())
      })

      let selectedChoices: PackageUpgradeChoice[] = await selectionPromise
      printWarnings()
      const outdatedPackages = this.detector.getOutdatedPackagesOnly(latestPackages)
      if (!progress.isLoading && outdatedPackages.length === 0 && selectedChoices.length === 0) {
        const cooldown = this.detector.getCooldownDiagnostics()
        const notices = cooldown ? this.findCooldownNotices(selection) : []
        ConsoleUtils.showProgress('Checking for known vulnerabilities…')
        const { unfixed, unaudited } = await this.findUnfixed(latestPackages, selection, notices)
        const notOffered = notOfferedLines(latestPackages)
        ConsoleUtils.clearProgress()
        // Nothing that was not checked says anything about whether it is current.
        const unchecked = uncheckedSummary({
          failed: progress.failed,
          skipped: this.detector.getSkippedDependencies(),
          unreadable: this.detector.getUnreadableManifests(),
          unreadableFolders: this.detector.getUnreadableFolders(),
        })
        if (unchecked) {
          // Said only when the lookups are all there is to it.
          const lookups = `No updates found, but ${progress.failed} package(s) could not be checked`
          const why = unchecked === lookups ? ' — the registry lookup failed' : ''
          console.log(chalk.yellow(`⚠️  ${unchecked}${why}.`))
        } else if (unfixed.length > 0 || notOffered.length > 0) {
          console.log(chalk.yellow('No updates found.'))
        } else if (notices.length === 0) {
          console.log(chalk.green('✅ Everything is up to date — no upgrades needed.'))
        }
        if (cooldown && notices.length > 0) {
          const lines = describeCooldownNotices(notices, cooldown)
          console.log(chalk.yellow(`⚠️  ${lines.join('\n')}`))
        }
        if (unfixed.length > 0) console.log(chalk.yellow(`⚠️  ${unfixed.join('\n')}`))
        // Saying "up to date" and stopping there would hide the fact that newer
        // versions exist and were deliberately withheld.
        const held = countHeldPackages(latestPackages, { hiddenOnly: true })
        if (held > 0) {
          console.log(
            chalk.yellow(
              `⏳ ${held} package(s) have a newer version held by the release-age cooldown.`
            )
          )
        }
        if (notOffered.length > 0) console.log(chalk.yellow(notOffered.join('\n')))
        // The picker closed without showing its "Audit failed".
        if (unaudited > 0) {
          console.log(
            chalk.yellow(
              `⚠️  ${unaudited} package(s) could not be checked for known vulnerabilities — the audit failed.`
            )
          )
        }
        return
      }

      // Interactive selection and confirmation loop
      let shouldProceed: boolean | null = false

      while (true) {
        if (selectedChoices.length === 0) {
          console.log(chalk.yellow('Nothing selected — no changes made.'))
          return
        }

        // Validate selected choices before confirmation
        this.validateSelectedChoices(selectedChoices, latestPackages)

        // Confirm upgrade
        const { isLoading, total } = progress
        const notIncluded = isLoading ? { count: total - listedPackages, total } : undefined
        shouldProceed = await this.ui.confirmUpgrade(selectedChoices, notIncluded)
        if (scanError) throw scanError.error

        if (shouldProceed === null) {
          // User pressed N - go back to the list, which has kept the selection and has got the
          // packages that arrived in the meantime.
          ConsoleUtils.clearProgress()
          selectedChoices = await this.ui.selectPackagesToUpgradeProgressive(
            selection,
            progress,
            (handle) => {
              session = handle
            }
          )
          continue
        }

        if (!shouldProceed) {
          console.log(chalk.yellow('Upgrade cancelled.'))
          return
        }

        // User confirmed - break out of loop and proceed
        break
      }

      if (this.verify) {
        await new VerifiedUpgrade(this.upgrader, this.verify).run(selectedChoices)
      } else {
        await this.upgrader.upgradePackages(selectedChoices)
      }
    } catch (error) {
      printWarnings()
      console.error(chalk.red(`Error: ${error}`))
      process.exit(2)
    } finally {
      scanController.abort()
      this.ui.stopSecurityAudit()
    }
  }

  /** The vulnerabilities that no upgrade fixes but the user can do something about. */
  private findCooldownNotices(selection: SelectionList): CooldownNotice[] {
    return selection.items.flatMap((state) =>
      state.vulnerability
        ? cooldownNotice(
            { ...state, currentVersion: state.currentVersionSpecifier },
            state.vulnerability
          )
        : []
    )
  }

  /**
   * Known vulnerabilities that stay, as lines to print, when there is nothing to upgrade to. The
   * picker lists upgrades, so most of these packages have no row, and "up to date" would hide them.
   * Those in `notices` are left out: they are named already. `unaudited` counts the packages nobody could be asked about.
   */
  private async findUnfixed(
    packages: PackageInfo[],
    selection: SelectionList,
    notices: CooldownNotice[]
  ): Promise<{ unfixed: string[]; unaudited: number }> {
    const audit = await this.ui.getDeclaredAudit()
    const rows = new Map(
      selection.items.map((row) => [auditKey(row.name, row.currentVersionSpecifier), row])
    )
    const named = new Set(notices.map(({ name, current }) => auditKey(name, current)))
    const names = new Set<string>()
    const lines = new Set<string>()
    const unaudited = new Set<string>()
    for (const { name, currentVersion, unpublished } of packages) {
      // One of the repo's own: npm knows another package by that name.
      if (unpublished) continue
      const key = auditKey(name, currentVersion)
      const row = rows.get(key)
      if (!row && audit?.failed.has(key)) unaudited.add(name)
      if (named.has(key)) continue
      const found = audit?.advisories.get(key)
      const count = row?.vulnerability?.count ?? found?.vulnerabilities.length ?? 0
      const severity = row?.vulnerability?.highestSeverity ?? found?.highestSeverity
      if (count === 0) continue
      names.add(name)
      lines.add(`  ${name}  ${currentVersion}  [vuln: ${count} ${severity}]`)
    }
    const title = `${names.size} package(s) have a known vulnerability that no upgrade on offer fixes:`
    return {
      unfixed: names.size > 0 ? [title, ...lines] : [],
      unaudited: unaudited.size + this.ui.getUnauditedCount(),
    }
  }

  private checkPrerequisites(): void {
    // Check if package.json exists
    if (!this.detector.hasPackageJson()) {
      throw new Error('No package.json found in current directory')
    }
  }

  private validateSelectedChoices(
    selectedChoices: PackageUpgradeChoice[],
    allPackages: PackageInfo[]
  ): void {
    // Validate that all selected packages have valid target versions
    const invalidChoices = selectedChoices.filter((choice) => {
      const packageInfo = allPackages.find(
        (pkg) =>
          pkg.name === choice.name &&
          pkg.packageJsonPath === choice.packageJsonPath &&
          pkg.type === choice.dependencyType
      )
      return !packageInfo || !choice.targetVersion
    })

    if (invalidChoices.length > 0) {
      throw new Error(
        `Invalid selections detected: ${invalidChoices.map((c) => c.name).join(', ')}. Please review your selections.`
      )
    }

    // Print summary of what will be upgraded
    const files = new Map<string, number>()
    for (const path of new Set(selectedChoices.map((c) => c.packageJsonPath))) {
      files.set(basename(path), (files.get(basename(path)) ?? 0) + 1)
    }
    const uniquePackages = new Set(selectedChoices.map((c) => c.name))

    console.log(`\n${chalk.bold('📋 Upgrade Summary')}`)
    console.log(chalk.gray('─'.repeat(50)))
    console.log(`${chalk.cyan(uniquePackages.size.toString())} package(s) will be upgraded`)
    // -g scans a made-up package.json, which is not what changes.
    if (this.global) console.log('They are installed globally, no file of a project is modified')
    else {
      for (const [name, count] of files) {
        console.log(`${chalk.cyan(count.toString())} ${name} file(s) will be modified`)
      }
    }

    const majorUpgrades = selectedChoices.filter((c) =>
      isBreakingUpgrade(c.currentVersionSpecifier, c.targetVersion)
    ).length
    const rangeUpgrades = selectedChoices.length - majorUpgrades

    if (rangeUpgrades > 0) {
      console.log(`  ${chalk.yellow('●')} ${rangeUpgrades} minor/patch upgrade(s)`)
    }
    if (majorUpgrades > 0) {
      console.log(`  ${chalk.red('●')} ${majorUpgrades} major upgrade(s)`)
    }
    console.log(chalk.gray('─'.repeat(50)))
  }
}

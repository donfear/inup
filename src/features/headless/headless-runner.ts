import { dirname, resolve } from 'node:path'
import chalk from 'chalk'
import { packagesWithHolds } from '../../shared/cooldown'
import { formatAge } from '../../shared/duration'
import { InstalledVersions } from '../../shared/installed-versions'
import { compareManifestPaths } from '../../shared/manifest-order'
import { PackageManagerDetector } from '../../shared/package-manager'
import { findBlockingPatch } from '../../shared/pnpm-patches'
import { registryRefusals } from '../../shared/registry/registry-config'
import { ConsoleUtils } from '../../shared/terminal'
import type { PackageInfo, PackageUpgradeChoice, UpgradeOptions } from '../../shared/types'
import { applyVersionPrefix, findHighestPatchVersion } from '../../shared/versions'
import {
  AskedAhead,
  type AuditFailure,
  type AuditPackageInput,
  auditKey,
  describeCooldownNotices,
  fetchVulnerabilitiesPerVersion,
  type HeadlessVulnerability,
  KnownAdvisories,
  remainingQuestions,
  summarizeVulnerabilities,
  versionsInQuestion,
} from '../audit'
import type { ReleaseHistory } from '../changelog'
import { PackageDetector, PackageUpgrader, unreadableFiles, VerifiedUpgrade } from '../upgrade'
import { renderAgentReport } from './agent-report'
import { describeMovedPeerRanges } from './moved-peer-ranges'
import {
  buildHeadlessReport,
  cooldownNotices,
  failedLookupNames,
  type HeadlessRunFindings,
  renderNothingUpgraded,
  renderPlainReport,
  unofferedFixLines,
  upToFive,
} from './report'
import type { ApplyTarget, HeadlessNotInstalled, HeadlessOptions } from './types'
import { upgradePaths } from './upgrade-paths'

/**
 * Non-interactive entry point. Resolves the outdated list without rendering the TUI, then either
 * emits a JSON report (--json), a short one for AI agents (--agent) or a plain line-based report.
 * With --check, sets a non-zero exit code when updates exist, or the cooldown leaves a vulnerability
 * to do something about, so CI can gate on it. With --apply, writes the bumps to package.json and
 * runs install — the only non-interactive write path.
 *
 * This is the headless counterpart to the interactive `UpgradeRunner`; it shares the
 * `PackageDetector` (scan/resolve) and, for --apply, the `PackageUpgrader` (write + install).
 */
export class HeadlessRunner {
  private detector: PackageDetector
  private options?: UpgradeOptions

  constructor(options?: UpgradeOptions) {
    this.options = options
    this.detector = new PackageDetector(options, { quickStart: true })
  }

  async run(options: HeadlessOptions): Promise<void> {
    try {
      if (!this.detector.hasPackageJson()) {
        throw new Error('No package.json found in current directory')
      }

      // `inup react` or `only` in the config file, said every run: a missing comma (`inup -i react
      // react-dom`) turns a name into the filter. stderr keeps `--json` stdout a pure document.
      const only = this.options?.onlyPackages ?? []
      if (only.length > 0) console.error(chalk.gray(`Checking only ${only.join(', ')}`))

      // Said every run too: it may come from the package manager's config rather than inup's, and
      // a version it holds back would otherwise look like one inup missed.
      const cooldown = this.detector.getCooldownDiagnostics()
      if (cooldown) {
        const age = formatAge(cooldown.minimumReleaseAge)
        console.error(chalk.gray(`Release-age cooldown: ${age}, from ${cooldown.source}`))
      }

      // --no-audit: no advisory request at all, and the report says vulnerabilities are unknown.
      const audit = this.options?.audit ?? true
      // The bulk advisory request needs only name → declared specifier (every one of
      // them, so each declaration gets its own advisories), which the detector knows
      // before it touches the registry. Start it from the `initial` event so it
      // overlaps the fetch instead of adding a round-trip at the end.
      // A registry that fails costs only its own packages' advisories: each failure is kept, the
      // run warns about it at the end, and the report names the packages it left unchecked.
      let audited: Promise<KnownAdvisories> | undefined
      let soon: ReturnType<HeadlessRunner['askWhenKnown']> | undefined
      const auditFailures: AuditFailure[] = []
      // A second request follows, about versions that only the lookups name. It goes out early: what
      // a run before had to ask with the first, and on a first run about the vulnerable packages as
      // soon as their lookups are in. Neither with --apply, which asks about what the install left
      // behind.
      const cwd = this.options?.cwd ?? process.cwd()
      const ahead =
        audit && !options.apply
          ? new AskedAhead(`${options.agent ? 'agent' : 'report'}:${resolve(cwd)}`)
          : undefined
      // Not for --agent, which has something to say about every update, so about every lookup.
      if (ahead && !options.agent) soon = this.askWhenKnown(ahead)
      let packages: PackageInfo[] = []
      await this.detector.streamOutdatedPackages((event) => {
        if (event.type === 'warning') {
          // Off the progress line first, or the warning starts mid-line after it.
          ConsoleUtils.clearProgress()
          console.warn(chalk.yellow(event.payload.message))
        } else if (event.type === 'status') {
          const { phase, packageJsonFiles, scanningDir } = event.payload.progress
          const count = packageJsonFiles ?? 0
          switch (phase) {
            case 'discovering':
              ConsoleUtils.showProgress(
                scanningDir
                  ? `Scanning ${scanningDir} (found ${count})`
                  : 'Scanning repository for package.json files…'
              )
              break
            case 'collecting':
              ConsoleUtils.showProgress(`Found ${count} package.json file${count === 1 ? '' : 's'}`)
              ConsoleUtils.showProgress('Reading dependencies…')
              break
            case 'resolving':
              ConsoleUtils.showProgress('Identifying unique packages…')
              break
            case 'done':
              break
          }
        } else if (event.type === 'initial' && audit) {
          const { declaredVersions } = event.payload
          audited = auditDeclared(declaredVersions, auditFailures).then((known) => {
            soon?.answered(known, declaredVersions)
            return known
          })
          ahead?.optionally(() => ahead.recall(declaredVersions))
        } else if (event.type === 'package') {
          soon?.lookedUp(event.payload.packageName, event.payload.packageInfo)
        } else if (event.type === 'complete') {
          soon?.stop()
          packages = event.payload.packages
          ConsoleUtils.clearProgress()
        }
      })
      const outdated = this.detector.getOutdatedPackagesOnly(packages)

      const [known = new KnownAdvisories(), changelogs] = await Promise.all([
        audited,
        options.changelog ? this.fetchChangelogs(outdated) : undefined,
      ])

      // Before the report is built, so it can say which packages --apply left alone and why.
      if (options.apply) {
        this.holdPatchedPackages(outdated, options.target ?? 'minor')
      }

      const cooldownResult = this.detector.getCooldownDiagnostics()

      // A cooldown that could not act must say so. It fails open on missing publish times, so
      // staying quiet here would present an inert control as a satisfied one — and this is the
      // path CI gates on. stderr keeps `--json` stdout a pure document.
      if (cooldownResult && !cooldownResult.publishTimesAvailable) {
        console.error(
          chalk.yellow(
            `Warning: the release-age cooldown (${cooldownResult.minimumReleaseAge} minutes, from ${cooldownResult.source}) had no effect — the registry did not return publish times for any package.`
          )
        )
      }

      // An audit that failed reads like a clean one: no advisories. Say so, as for failed lookups,
      // naming each registry that failed.
      warnAboutFailedAudit('vulnerabilities could not be checked', auditFailures)

      // A failed lookup is left out of `outdated` just like an up-to-date package, so without
      // this an expired registry token or an outage would read as a clean run.
      const failed = failedLookupNames(packages)
      if (failed.length > 0) {
        console.error(
          chalk.yellow(
            `Warning: ${failed.length} package(s) could not be checked — the registry lookup failed: ${upToFive(failed)}`
          )
        )
      }

      // --apply writes the bumps + lockfile. The scan above already honored the config file
      // (ignore/exclude/scanDirs), so the set we write is exactly the set we report — never more.
      const { target = 'minor' } = options
      const choices = this.buildChoices(options.apply ? outdated : [], target)
      // A run that writes nothing has nothing to say but the report.
      const plain = !options.json && !options.agent && choices.size === 0
      let assessed: Assessed
      try {
        if (choices.size > 0) await this.applyUpgrades(choices, options)
      } finally {
        assessed = await this.assess(known, packages, outdated, options, ahead)
        // Last, below the install's own output, and also when the install failed. The plain report
        // says it on stdout.
        if (!plain) this.warnAboutOpenHoles(assessed.vulnerabilities)
        const movedPeers = await describeMovedPeerRanges([...choices.keys()], this.options)
        if (movedPeers) console.error(chalk.yellow(movedPeers))
      }
      const { vulnerabilities, installed } = assessed
      const unreadable = this.detector.getUnreadableManifests()
      const findings: HeadlessRunFindings = {
        cooldown: cooldownResult,
        auditFailures,
        unreadable,
        unreadableFolders: this.detector.getUnreadableFolders(),
        skipped: this.detector.getSkippedDependencies(),
        ignored: this.detector.getIgnoredPackages(),
        changelogs,
        notInstalled: this.findNotInstalled(outdated, options),
        known,
        installed,
      }

      if (options.json || options.agent) {
        // From the outdated set found before --apply: the report describes what this run addressed,
        // marking what --apply held back or --verify put back. stdout is reserved for it alone.
        const report = buildHeadlessReport(
          packages,
          outdated,
          audit ? vulnerabilities : null,
          findings
        )
        console.log(
          options.json
            ? JSON.stringify(report, null, 2)
            : renderAgentReport(report, {
                root: cwd,
                only,
                global: this.options?.global ?? false,
                apply: options.apply ?? false,
                verify: this.options?.verify,
                refused: registryRefusals(failed),
              })
        )
      } else if (plain) {
        console.log(renderPlainReport(outdated, vulnerabilities, packages, findings))
        if (options.apply && outdated.length > 0) {
          console.log(`\n${renderNothingUpgraded(outdated, target)}`)
        }
      }

      if (options.check && unreadable.length > 0) {
        const files = unreadableFiles(unreadable)
        // Only a package.json can be left out.
        const hint = unreadable.some(({ packageJsonPath }) => packageJsonPath.endsWith('.json'))
          ? ' If one is broken on purpose, such as a test fixture, add its folder to "exclude" in the config file.'
          : ''
        console.error(
          chalk.yellow(
            `--check exits 2, because ${unreadable.length} ${files} could not be read.${hint}`
          )
        )
      }
      // Exit 1 only means "there is something to do" (like `prettier --check`): an update, a fix to
      // take past the cooldown, or a vulnerable release to go back from that is so fresh that the
      // cooldown would not have let it in. Nobody would do these after a green check. Any other
      // vulnerability that no version fixes leaves nothing to do. 2 is reserved for errors. A failed
      // lookup or an unreadable file is one — the check could not be completed — so it wins over 1.
      // A range that is left as written and a folder that can't be opened are said, and fail nothing:
      // both are there on purpose often enough.
      if (options.check && (failed.length > 0 || unreadable.length > 0)) {
        process.exitCode = 2
      } else if (
        options.check &&
        (outdated.length > 0 || cooldownNotices(vulnerabilities).length > 0)
      ) {
        process.exitCode = 1
      }
    } catch (error) {
      console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`))
      process.exit(2)
    }
  }

  /**
   * What is known about the vulnerabilities of every package, and which version of it is installed.
   * Asks about the versions the report has something to say on: whether an update fixes a hole, and
   * for an agent, who acts on every line, also whether the installed version or an update has one.
   * Looking up what is installed takes time in a big monorepo, so --json only has it where it
   * matters. After --apply, so it is what the install put there.
   */
  private async assess(
    known: KnownAdvisories,
    packages: PackageInfo[],
    outdated: PackageInfo[],
    { agent }: HeadlessOptions,
    ahead: AskedAhead | undefined
  ): Promise<Assessed> {
    const vulnerable = vulnerableAmong(packages, known)
    const shown = agent
      ? [...new Set([...outdated, ...packagesWithHolds(packages), ...vulnerable])]
      : vulnerable
    const installed = this.findInstalled(shown)
    const failures: AuditFailure[] = []
    const first = await known.ask(
      questionsAbout(shown, installed),
      (failure) => failures.push(failure),
      { requests: ahead?.requests }
    )
    // Rarely any: only when nothing on offer fixes a hole.
    const second = await known.ask(
      remainingQuestions(packages, known, installed),
      (failure) => failures.push(failure),
      { requests: ahead?.requests }
    )
    ahead?.remember([first, second])
    ahead?.stop()
    warnAboutFailedAudit(
      'the installed and the newer versions could not be checked for vulnerabilities',
      failures
    )
    return { installed, vulnerabilities: summarizeVulnerabilities(packages, known, installed) }
  }

  /**
   * Sends what `assess` asks first about the vulnerable packages once their lookups and the first
   * answer are in, while the other lookups go on. `assess` then finds the answer on its way.
   */
  private askWhenKnown(ahead: AskedAhead) {
    const lookups = new Map<string, PackageInfo[]>()
    let pending: { known: KnownAdvisories; names: string[] } | undefined
    // Once sent, or once every lookup is in and `assess` is about to ask by itself.
    let over = false
    const send = () => {
      if (over || !pending?.names.every((name) => lookups.has(name))) return
      over = true
      const { known, names } = pending
      ahead.optionally(() => {
        const packages = names.flatMap((name) => lookups.get(name) as PackageInfo[])
        const vulnerable = vulnerableAmong(packages, known)
        ahead.send(known.question(questionsAbout(vulnerable, this.findInstalled(vulnerable))))
      })
    }
    return {
      answered: (known: KnownAdvisories, declared: AuditPackageInput[]) => {
        const holes = declared.filter(({ name, version }) => known.of(name, version)?.length)
        pending = { known, names: [...new Set(holes.map(({ name }) => name))] }
        send()
      },
      lookedUp: (name: string, packages: PackageInfo[]) => {
        lookups.set(name, packages)
        send()
      },
      stop: () => {
        over = true
      },
    }
  }

  /**
   * A pnpm catalog entry is installed in the packages that use it, not next to the
   * pnpm-workspace.yaml that declares it.
   */
  private findInstalled(packages: PackageInfo[]): Map<PackageInfo, string | undefined> {
    const installed = new InstalledVersions(this.detector.installPlaces)
    return new Map(
      packages.map((pkg) => {
        const manifests = pkg.catalogReferencedBy ?? [pkg.packageJsonPath]
        return [pkg, installed.find(pkg.name, pkg.applied ?? pkg.currentVersion, manifests)]
      })
    )
  }

  /**
   * The files that --apply wrote without an install. An agent hears it before as well, because the
   * report has the command that writes them.
   */
  private findNotInstalled(
    outdated: PackageInfo[],
    { apply, agent }: HeadlessOptions
  ): HeadlessNotInstalled[] | undefined {
    if (!apply && !agent) return undefined
    const written = outdated.filter(({ type, applied }) =>
      agent ? type !== 'peerDependencies' : applied !== undefined
    )
    const paths = [...new Set(written.map((pkg) => pkg.packageJsonPath))].sort(compareManifestPaths)
    return paths.flatMap((packageJsonPath) => {
      const reason = this.detector.installPlaces.whyNotInstalled(dirname(packageJsonPath))
      return reason ? [{ packageJsonPath, reason }] : []
    })
  }

  /** Loaded on demand: most headless runs never read release notes. */
  private async fetchChangelogs(outdated: PackageInfo[]): Promise<ReleaseHistory[]> {
    ConsoleUtils.showProgress('Reading release notes…')
    const { ReleaseHistoryService } = await import('../changelog')
    const changelogs = await new ReleaseHistoryService().fetchHistories(upgradePaths(outdated))
    ConsoleUtils.clearProgress()
    return changelogs
  }

  /** Warn on stderr about each known vulnerability that no upgrade fixes but the user can act on. */
  private warnAboutOpenHoles(vulnerabilities: Map<PackageInfo, HeadlessVulnerability>): void {
    const cooldown = this.detector.getCooldownDiagnostics()
    const held = cooldown ? describeCooldownNotices(cooldownNotices(vulnerabilities), cooldown) : []
    for (const lines of [held, unofferedFixLines(vulnerabilities)]) {
      if (lines.length > 0) console.error(chalk.yellow(`Warning: ${lines.join('\n')}`))
    }
  }

  /**
   * Apply the upgrades that `buildChoices` picked from the already-filtered outdated set. Reuses the
   * interactive write path (`PackageUpgrader`) verbatim — we only build the choices programmatically
   * instead of from a TUI selection. No path/package filtering happens here.
   */
  private async applyUpgrades(
    choices: Map<PackageInfo, PackageUpgradeChoice>,
    { json, agent = false }: HeadlessOptions
  ): Promise<void> {
    const quiet = !!json || agent
    const packageManager = PackageManagerDetector.resolve(this.options)
    // With --json or --agent, run the upgrader quietly: its own progress + the install child's
    // stdout go to stderr, leaving stdout for the report only.
    const upgrader = new PackageUpgrader(packageManager, {
      quiet,
      global: this.options?.global,
      places: this.detector.installPlaces,
      cwd: this.options?.cwd,
    })
    const command = this.options?.verify
    if (!command) {
      markApplied(choices, await upgrader.upgradePackages([...choices.values()]))
      return
    }

    const cwd = this.options?.cwd ?? process.cwd()
    const verified = new VerifiedUpgrade(upgrader, { command, cwd, quiet, captureOutput: agent })
    const { reverted, installFailed, written } = await verified.run([...choices.values()])
    markApplied(choices, written)
    // So the report never lists an upgrade --verify put back as applied.
    for (const [pkg, choice] of choices) {
      if (reverted.includes(choice.name)) pkg.revertedByVerify = command
      if (installFailed.includes(choice.name)) pkg.installFailed = true
    }
  }

  /**
   * Mark the packages --apply must not bump because a pnpm patch is pinned to the version they
   * would leave. pnpm refuses to install with a patch that matches nothing, so writing the bump
   * would fail the whole run — every other upgrade with it. Said out loud on stderr: a package
   * skipped in silence looks exactly like one that is up to date.
   */
  private holdPatchedPackages(outdated: PackageInfo[], target: ApplyTarget): void {
    const held = new Set<string>()
    for (const pkg of outdated) {
      if (pkg.type === 'peerDependencies') continue
      const targetVersion = this.resolveTargetVersion(pkg, target)
      if (!targetVersion) continue
      const patch = findBlockingPatch(pkg.name, pkg.patchPins, targetVersion)
      if (!patch) continue
      pkg.heldByPatch = patch
      held.add(`${pkg.name} (patch ${patch})`)
    }

    if (held.size > 0) {
      console.error(
        chalk.yellow(
          `Warning: ${held.size} package(s) were not upgraded — a pnpm patch is pinned to the installed version, and upgrading would leave it unused: ${[...held].join(', ')}. Upgrade these by hand and re-create the patch.`
        )
      )
    }
  }

  /**
   * Build the upgrade choice for each outdated package per the version policy, keyed by that
   * package. Mirrors `createUpgradeChoices` in the TUI: preserves the original range prefix (^/~)
   * unless --save-exact.
   *
   * - minor: take the in-range target (`rangeVersion`); skip packages whose only update is a
   *   major (no in-range bump). Uses upgradeType 'range'.
   * - patch: take the highest patch in the current major.minor line; skip packages whose only
   *   update crosses a minor (or major) boundary. Uses upgradeType 'range'.
   * - latest: take `latestVersion`; uses upgradeType 'latest' (majors included).
   *
   * peerDependencies are never written, at any target: they stay in the report only. Neither are
   * packages held by a pinned pnpm patch.
   */
  private buildChoices(
    outdated: PackageInfo[],
    target: ApplyTarget
  ): Map<PackageInfo, PackageUpgradeChoice> {
    const saveExact = this.options?.saveExact ?? false
    const choices = new Map<PackageInfo, PackageUpgradeChoice>()

    for (const pkg of outdated) {
      // A peer range says which host versions a library supports; it is not a version to install.
      // Raising its floor silently drops support for every older host, so that stays a person's call.
      if (pkg.type === 'peerDependencies') continue
      if (pkg.heldByPatch) continue

      const targetVersion = this.resolveTargetVersion(pkg, target)
      if (!targetVersion) continue

      const targetVersionWithPrefix = saveExact
        ? targetVersion
        : applyVersionPrefix(pkg.currentVersion, targetVersion)

      choices.set(pkg, {
        name: pkg.name,
        packageJsonPath: pkg.packageJsonPath,
        dependencyType: pkg.type,
        upgradeType: target === 'latest' ? 'latest' : 'range',
        targetVersion: targetVersionWithPrefix,
        currentVersionSpecifier: pkg.currentVersion,
        catalog: pkg.catalog,
      })
    }

    return choices
  }

  /** Resolve the version a package should be bumped to under the given policy, or null to skip. */
  private resolveTargetVersion(pkg: PackageInfo, target: ApplyTarget): string | null {
    if (target === 'latest') {
      // ignoreMajor holds matched packages to their in-range bump even under
      // --target latest; without a range update there is nothing to write.
      if (pkg.majorIgnored) {
        return pkg.hasRangeUpdate ? pkg.rangeVersion || null : null
      }
      return pkg.latestVersion || null
    }
    if (target === 'patch') {
      // Strictly patch-level: computed from the full version list, not `rangeVersion` (which may
      // be a minor bump). Null when the only updates cross a minor boundary.
      const skipped = new Set(pkg.skippedVersions)
      const offered = (pkg.allVersions ?? []).filter((version) => !skipped.has(version))
      return findHighestPatchVersion(pkg.currentVersion, offered, pkg.majorIgnored)
    }
    // minor: in-range bump only; major-only updates are skipped.
    if (!pkg.hasRangeUpdate) return null
    return pkg.rangeVersion || null
  }
}

interface Assessed {
  vulnerabilities: Map<PackageInfo, HeadlessVulnerability>
  /** For the packages the report says something about, where it could be told. */
  installed: Map<PackageInfo, string | undefined>
}

/** Asks about every declared version, and never rejects: a registry that fails is in `failures`. */
async function auditDeclared(
  declared: AuditPackageInput[],
  failures: AuditFailure[]
): Promise<KnownAdvisories> {
  const found = await fetchVulnerabilitiesPerVersion(declared, {
    onFailure: (failure) => failures.push(failure),
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    failures.push({ registry: null, packages: declared, message })
    return undefined
  })
  const failed = new Set(
    failures.flatMap(({ packages }) => packages.map((pkg) => auditKey(pkg.name, pkg.version)))
  )
  const checked = declared.filter(({ name, version }) => !failed.has(auditKey(name, version)))
  return new KnownAdvisories(checked, found)
}

function vulnerableAmong(packages: PackageInfo[], known: KnownAdvisories): PackageInfo[] {
  return packages.filter((pkg) => known.of(pkg.name, pkg.currentVersion)?.length)
}

/** What the report has to know about these packages. */
function questionsAbout(
  packages: PackageInfo[],
  installed: Map<PackageInfo, string | undefined>
): { name: string; versions: string[] }[] {
  return packages.map((pkg) => ({
    name: pkg.name,
    versions: versionsInQuestion(pkg, installed.get(pkg)),
  }))
}

/** Warn on stderr about each registry whose advisory request failed. Up to five names, then a count. */
function warnAboutFailedAudit(what: string, failures: AuditFailure[]): void {
  for (const { registry, packages, message } of failures) {
    const names = [...new Set(packages.map((pkg) => pkg.name))]
    console.error(
      chalk.yellow(
        `Warning: ${what}${registry ? ` at ${registry}` : ''} — ${message}. ${names.length} package(s) not audited: ${upToFive(names)}`
      )
    )
  }
}

/** Stamp each package whose choice was written with the specifier it now has. */
function markApplied(
  choices: Map<PackageInfo, PackageUpgradeChoice>,
  written: PackageUpgradeChoice[]
): void {
  const applied = new Set(written)
  for (const [pkg, choice] of choices) {
    if (applied.has(choice)) pkg.applied = choice.targetVersion
  }
}

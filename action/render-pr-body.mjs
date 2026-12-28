/**
 * Render a human-readable PR body from an `inup --json` report.
 *
 * Reads the JSON document on argv[2] (a file path) or stdin, and writes GitHub-flavored markdown to
 * stdout. The body is the product's differentiator: it makes the vulnerability-fix verdict
 * (does the in-range bump already clear the CVE, or only the major?) and the skipped majors visible.
 *
 * Pure Node, no dependencies — runs in the Action via `node`.
 */

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** @typedef {import('../src/features/headless/types').HeadlessReport} HeadlessReport */

export function readInput(argv = process.argv, stdin = 0) {
  const path = argv[2]
  const raw = path && path !== '-' ? readFileSync(path, 'utf-8') : readFileSync(stdin, 'utf-8')
  return JSON.parse(raw)
}

/** A short verdict on whether upgrading clears every advisory on this package. */
export function vulnVerdict(vuln) {
  if (!vuln) return ''
  if (vuln.fixedByRange) return `🟢 fixed by in-range bump`
  const { heldFix, ignoredFix, count } = vuln
  const has = (fix) => {
    const does = fixDoes(fix, count)
    return `, ${fix.version} ${does === 'fixes it' ? 'has a fix' : does}`
  }
  const held = heldFix ? `${has(heldFix)} but is held by the cooldown` : ''
  const ignored = ignoredFix
    ? `${has(ignoredFix)} but \`ignoreMajor\` and the cooldown hold it back`
    : ''
  if (vuln.fixedByLatest) return `🟠 fixed only by major (latest)${held}`
  if (vuln.fixUnknown) return `⚪ not checked whether an upgrade fixes it${held}${ignored}`
  return `🔴 not fixed by any upgrade${held}${ignored}`
}

/** What a held version does about the `count` advisories of a package. */
function fixDoes({ clears, adds }, count) {
  if (clears === count && !adds) return 'fixes it'
  return `fixes ${clears}${adds ? `, has ${adds} of its own` : ''}`
}

/** What a table says about a package's security. A dash means that no vulnerability is known. */
function securityCell(entry) {
  if (entry.vulnerability) return vulnVerdict(entry.vulnerability)
  return entry.auditFailed ? 'not checked' : '—'
}

export function severityBadge(sev) {
  const map = {
    critical: '🟣 critical',
    high: '🔴 high',
    moderate: '🟠 moderate',
    low: '🟡 low',
    info: 'ℹ️ info',
  }
  return map[sev] ?? sev
}

export function escapeCell(value) {
  return String(value).replace(/\|/g, '\\|')
}

export function stripVersionPrefix(version) {
  return String(version).replace(/^[^\d]+/, '')
}

export function applyVersionPrefix(current, target) {
  const prefixMatch = String(current).match(/^([^\d]+)/)
  return `${prefixMatch ? prefixMatch[1] : ''}${target}`
}

/**
 * Whether this entry's in-range bump actually changed the version this PR installs. The report has
 * no explicit "applied" flag, so we derive it: under minor/patch, `range` is the version satisfying
 * the current spec, and it's only a real change when it differs from the current spec's version
 * (prefix stripped). Entries where only a major exists have `range === current` and aren't applied.
 * Peer ranges never are: `--apply` does not rewrite peerDependencies. Neither is a package held by
 * a pinned pnpm patch, or one `--verify` put back.
 */
export function wasApplied(e) {
  if (e.type === 'peerDependencies') return false
  if (e.heldByPatch || e.revertedByVerify) return false
  const cleanCurrent = stripVersionPrefix(e.current)
  return e.range !== cleanCurrent && e.range !== e.current
}

/**
 * Where the upgrade is written: the dependency type, plus the pnpm catalog when the range lives in
 * pnpm-workspace.yaml instead of a package.json — reviewers should know the diff touches the
 * workspace file.
 */
export function sourceLabel(e) {
  return e.catalog ? `${e.type} · catalog:${e.catalog}` : e.type
}

/**
 * Collapse monorepo duplicates. The report carries one entry per (package, packageJsonPath, type),
 * so the same upgrade (e.g. @apollo/client ^4.2.1 → 4.2.3) appears once per workspace and again per
 * dependency type. Reviewers only care about the unique change, so we key on name+range+latest and
 * keep the first entry — preserving its vulnerability/major flags, which are package-level facts.
 * Catalog entries stay distinct from same-range direct deps: they are written to different files.
 * Peer entries stay distinct too: they are never written, so one must not stand in for a real bump.
 */
export function dedupe(entries) {
  const seen = new Map()
  for (const e of entries) {
    const peer = e.type === 'peerDependencies' ? '@peer' : ''
    const key = `${e.name}@${e.range}@${e.latest}@${e.catalog ?? ''}${peer}`
    if (!seen.has(key)) seen.set(key, e)
  }
  return [...seen.values()]
}

/** Coarse human age — minutes under an hour, then hours, then days. */
export function formatAge(minutes) {
  if (minutes < 60) return `${minutes}m`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`
  return `${Math.floor(minutes / (60 * 24))}d`
}

/** The cooldown in force and who set it: it may be the package manager's, not this Action's input. */
export function cooldownLabel({ cooldown } = {}) {
  if (!cooldown) return 'release-age cooldown'
  const source = cooldown.source ? `, from \`${cooldown.source}\`` : ''
  return `release-age cooldown (${formatAge(cooldown.minimumReleaseAge)}${source})`
}

/**
 * Known vulnerabilities whose fix exists and only waits for the cooldown. Above everything else:
 * inup did not apply these, and nothing in the diff says so.
 */
export function heldFixSection(report) {
  const seen = new Map()
  for (const h of report.heldByCooldown ?? []) {
    if (h.vulnerability?.heldFix) seen.set(`${h.name}@${h.current}`, h)
  }
  if (seen.size === 0) return []

  const lines = ['> [!CAUTION]']
  lines.push(
    `> The ${cooldownLabel(report)} holds back the fix for a known vulnerability. It is **not applied**.`,
    '>'
  )
  for (const { name, current, vulnerability, count: versions } of seen.values()) {
    const { count, highestSeverity, heldFix } = vulnerability
    const does = fixDoes(heldFix, count)
    const fixes = does === 'fixes it' ? '' : `, ${does}`
    const left =
      heldFix.eligibleInMinutes > 0 ? `, ${formatAge(heldFix.eligibleInMinutes)} left` : ''
    const more = versions > 1 ? ` (+${versions - 1} more held)` : ''
    // The hint has `@scope/name` in it, which GitHub would take for a mention outside of code.
    lines.push(
      `> - \`${name}\` \`${current}\` → **${heldFix.version}** — ${count} advisory(ies)${fixes}, highest ${severityBadge(highestSeverity)}, published ${formatAge(heldFix.ageMinutes)} ago${left}${more}. To take it now: \`${heldFix.takeEarly}\`.${ignoredFixNote(vulnerability)}`
    )
  }
  lines.push('')
  return lines
}

/** A vulnerable version that is itself inside the cooldown, and that nothing fixes. */
const isFreshVulnerable = (e) => Boolean(e.installedInCooldown && !e.vulnerability.heldFix)

/** Which version that `ignoreMajor` and the cooldown both keep out would do more, if one does. */
function ignoredFixNote({ ignoredFix, count }) {
  if (!ignoredFix) return ''
  return ` **${ignoredFix.version}** ${fixDoes(ignoredFix, count)}, but \`ignoreMajor\` and the cooldown hold it back.`
}

/** What is known of the versions that the config or the cooldown keeps out. */
function verdictOnNewer({ reason, latest, heldByCooldown: held, vulnerability }) {
  if (reason === 'ignoreMajor') return ` **${latest}** fixes it, but \`ignoreMajor\` holds it back.`
  if (vulnerability.ignoredFix) return ignoredFixNote(vulnerability)
  if (!held) return ''
  return reason === 'notChecked'
    ? ` Whether **${held.version}**, which is held back, fixes it was not checked.`
    : ` **${held.version}**, which is held back, does not fix it.`
}

/**
 * Known vulnerabilities in installed versions that are themselves inside the cooldown, without a
 * fix: a bad release that got in. Above everything else, because no upgrade helps.
 */
export function freshVulnerableSection(report) {
  const fresh = vulnerableWithoutUpgrade(report).filter(isFreshVulnerable)
  if (fresh.length === 0) return []

  const lines = ['> [!CAUTION]']
  lines.push(
    `> No upgrade on offer fixes a known vulnerability in a version that is itself inside the ${cooldownLabel(report)}. Consider an older version until there is a fix.`,
    '>'
  )
  for (const e of fresh) {
    const age = formatAge(e.installedInCooldown.ageMinutes)
    lines.push(
      `> - \`${e.name}\` \`${e.current}\` — ${advisoriesFound(e)}, published ${age} ago.${verdictOnNewer(e)}`
    )
  }
  lines.push('')
  return lines
}

/**
 * A warning when the configured cooldown could not act at all.
 *
 * The policy fails open on missing publish times, so a registry that doesn't expose `time`
 * produces an empty held list — indistinguishable from "every version is old enough". In CI
 * nobody reads stderr, so the PR body is the only place a reviewer would ever learn that the
 * supply-chain guard they configured did nothing.
 */
export function cooldownWarningSection(report) {
  const cooldown = report.cooldown
  if (!cooldown || cooldown.publishTimesAvailable) return []
  return [
    `> [!WARNING]`,
    `> The ${cooldownLabel(report)} had **no effect** on this run: the registry returned no publish times.`,
    `> Every version was treated as eligible.`,
    '',
  ]
}

/**
 * A warning when a registry failed to answer the request for security advisories.
 *
 * Its packages have no advisories in the report, just like packages without known ones, so a
 * reviewer has to be told which of the two it is.
 */
export function auditWarningSection(report) {
  // Older versions of inup, which `inup-version` can ask for, only mark the entries.
  const entries = [...report.outdated, ...(report.heldByCooldown ?? [])]
  const marked = entries.filter((e) => e.auditFailed).map((e) => e.name)
  const listed = (report.unaudited ?? []).flatMap(({ packages }) => packages)
  const names = [...new Set([...marked, ...listed])]
  if (names.length === 0) return []
  const shown = names
    .slice(0, 5)
    .map((name) => `\`${name}\``)
    .join(', ')
  const more = names.length > 5 ? ` and ${names.length - 5} more` : ''
  return [
    `> [!WARNING]`,
    `> **${names.length}** package(s) could not be checked for known vulnerabilities, because the request to their registry failed: ${shown}${more}.`,
    `> They may have some. The log of the workflow run has the reason.`,
    '',
  ]
}

/** The vulnerable packages without an upgrade, once for each range that is declared. */
function vulnerableWithoutUpgrade(report) {
  const entries = report.vulnerableWithoutUpdate ?? []
  return [...new Map(entries.map((e) => [`${e.name}@${e.current}`, e])).values()]
}

/** Links to the advisories. An address that is not GitHub's could be anything, and is left out. */
function advisoryLinks({ advisories }) {
  const links = advisories.flatMap(({ url }) => {
    const id = /^https:\/\/github\.com\/advisories\/(GHSA-[\w-]+)$/.exec(url)?.[1]
    return id ? [`[${id}](${url})`] : []
  })
  return links.length > 0 ? `: ${links.join(', ')}` : ''
}

/** How many advisories there are, the worst severity, and links. */
function advisoriesFound({ vulnerability }) {
  const { count, highestSeverity } = vulnerability
  return `${count} advisory(ies), highest ${severityBadge(highestSeverity)}${advisoryLinks(vulnerability)}`
}

/**
 * Known vulnerabilities that stay, because there is nothing to upgrade to. A fix that waits for the
 * cooldown, and a version that is itself inside it, are in the warnings at the top.
 */
export function unfixedSection(report) {
  const open = vulnerableWithoutUpgrade(report).filter(
    (e) => !e.vulnerability.heldFix && !e.installedInCooldown
  )
  if (open.length === 0) return []
  const why = {
    ignoreMajor: (e) => `${escapeCell(e.latest)} fixes it, \`ignoreMajor\` holds it back`,
    ignoreMajorAndCooldown: ({ vulnerability: { ignoredFix, count } }) =>
      `${escapeCell(ignoredFix.version)} ${fixDoes(ignoredFix, count)}, \`ignoreMajor\` and the cooldown hold it back`,
    notChecked: () => 'not checked whether a version fixes it',
  }
  return [
    '### 🔓 Known vulnerabilities without an upgrade',
    '',
    '| Package | Current | Vulnerability | Why |',
    '|---|---|---|---|',
    ...open.map((e) => {
      const reason = why[e.reason]?.(e) ?? 'no version on offer fixes it'
      return `| \`${escapeCell(e.name)}\` | ${escapeCell(e.current)} | ${advisoriesFound(e)} | ${reason} |`
    }),
    '',
  ]
}

/**
 * The release-age cooldown section: versions that exist but were deliberately withheld. Those of a
 * package in one of the warnings at the top are named there.
 *
 * Rendered even when nothing else was upgraded. A cooldown that silently skips a version is
 * indistinguishable from being up to date, which would let a reviewer conclude there is
 * nothing newer — the opposite of what a supply-chain control should communicate.
 */
export function heldSection(report) {
  const key = ({ name, current }) => `${name}@${current}`
  const warned = new Set(vulnerableWithoutUpgrade(report).filter(isFreshVulnerable).map(key))
  const held = (report.heldByCooldown ?? []).filter(
    (h) => !h.vulnerability?.heldFix && !warned.has(key(h))
  )
  if (held.length === 0) return []

  // Same monorepo collapse as the upgrades table: one line per unique withheld version.
  const seen = new Map()
  for (const h of held) {
    const key = `${h.name}@${h.version}`
    if (!seen.has(key)) seen.set(key, h)
  }

  const lines = ['### ⏳ Held by release-age cooldown', '']
  lines.push(
    `A newer version exists but is still inside the ${cooldownLabel(report)}, so it was **not** applied. ` +
      'Freshly published versions are the ones most likely to be a compromised release nobody has caught yet.'
  )
  lines.push('')
  lines.push('| Package | Held version | Published | Clears in | Versions held | Security |')
  lines.push('|---|---|---|---|---|---|')
  for (const h of seen.values()) {
    lines.push(
      `| \`${escapeCell(h.name)}\` | ${escapeCell(h.version)} | ${formatAge(h.ageMinutes)} ago | ${h.eligibleInMinutes > 0 ? formatAge(h.eligibleInMinutes) : 'next run'} | ${h.count} | ${securityCell(h)} |`
    )
  }
  lines.push('')
  return lines
}

/**
 * Packages `--apply` left alone because a pnpm patch is pinned to the installed version.
 *
 * pnpm refuses to install when a patch matches no package, so these are never part of the PR.
 * Listed so the reviewer knows the update exists and is theirs to do by hand.
 */
export function patchedSection(entries) {
  const held = entries.filter((e) => e.heldByPatch)
  if (held.length === 0) return []

  const lines = ['### 🩹 Held by pnpm patch (not applied)', '']
  lines.push(
    'These packages have a pnpm patch pinned to the installed version. Upgrading would leave the patch unused, ' +
      'which pnpm refuses to install, so they are **never upgraded automatically**. Upgrade them by hand and re-create the patch with `pnpm patch`.'
  )
  lines.push('')
  lines.push('| Package | Current | Available | Patch |')
  lines.push('|---|---|---|---|')
  for (const e of held) {
    lines.push(
      `| \`${escapeCell(e.name)}\` | ${escapeCell(e.current)} | ${escapeCell(e.latest)} | \`${escapeCell(e.heldByPatch)}\` |`
    )
  }
  lines.push('')
  return lines
}

/**
 * Upgrades `--verify` put back, because the verify command (from `.inuprc`) or already the install
 * failed with them. Listed so the reviewer knows the update exists and what it needs to land.
 */
export function revertedSection(entries) {
  const reverted = entries.filter((e) => e.revertedByVerify)
  const failing = reverted.filter((e) => !e.installFailed)
  const command = failing.length > 0 ? `\`${escapeCell(failing[0].revertedByVerify)}\`` : ''
  return [
    ...revertedTable(
      failing,
      `fails ${command}`,
      `With these upgrades ${command} fails`,
      'once your code is ready for them'
    ),
    ...revertedTable(
      reverted.filter((e) => e.installFailed),
      'the install fails',
      'With these upgrades the install fails',
      'once you know why: often a peer range or an engine rules them out'
    ),
  ]
}

function revertedTable(entries, title, reason, when) {
  if (entries.length === 0) return []
  return [
    `### ↩️ Reverted: ${title}`,
    '',
    `${reason}, so inup put them back and they are **not in this PR**. Upgrade them by hand ${when}.`,
    '',
    '| Package | Current | Available |',
    '|---|---|---|',
    ...entries.map(
      (e) => `| \`${escapeCell(e.name)}\` | ${escapeCell(e.current)} | ${escapeCell(e.latest)} |`
    ),
    '',
  ]
}

export function render(report) {
  const { summary } = report
  // Collapse monorepo duplicates up front so every section below counts and lists unique upgrades.
  // summary.outdated counts per-location entries, so it overcounts in workspaces — derive the unique
  // figure from the deduped set instead and report both so the number stays honest.
  const outdated = dedupe(report.outdated)
  const lines = []

  // Packages with a major beyond the applied in-range bump. Under the default minor policy the
  // major jump is listed but not applied; a package may appear here even though its in-range part
  // was applied (e.g. axios ^0.27.0 → 0.27.2 applied, but 0.28+ and 1.x still available).
  const majorOnly = outdated.filter((e) => e.hasMajorUpdate)

  lines.push('## 📦 Dependency upgrades')
  lines.push('')
  // null: nothing was checked, so there is no number to give.
  const vulnerableNote =
    summary.vulnerable === null
      ? 'not checked for known vulnerabilities'
      : `${outdated.filter((e) => e.vulnerability).length} with known vulnerabilities`
  const withoutUpgrade = vulnerableWithoutUpgrade(report).length
  const openNote =
    withoutUpgrade > 0
      ? ` **${withoutUpgrade}** more with a known vulnerability, but no upgrade.`
      : ''
  const uniqueNote =
    outdated.length !== summary.outdated ? ` (${summary.outdated} across workspaces)` : ''
  lines.push(
    `Scanned **${summary.total}** packages — **${outdated.length}** unique upgrade(s)${uniqueNote} ` +
      `(${majorOnly.length} with a major available, ${vulnerableNote}).${openNote}`
  )
  lines.push('')

  lines.push(...cooldownWarningSection(report))
  lines.push(...heldFixSection(report))
  lines.push(...freshVulnerableSection(report))
  const notAudited = auditWarningSection(report)
  lines.push(...notAudited)

  if (outdated.length === 0) {
    const held = heldSection(report)
    if (report.heldByCooldown?.length > 0) {
      lines.push('No upgrades were applied, but the cooldown is holding versions back.')
    } else if (withoutUpgrade > 0 || notAudited.length > 0) {
      lines.push('No upgrades were found.')
    } else {
      lines.push('Everything is up to date. 🎉')
    }
    const rest = [...unfixedSection(report), ...held]
    if (rest.length > 0) lines.push('', ...rest)
    return lines.join('\n')
  }

  // ---- Applied in this PR (the actual change set) ----
  // The table below lists every outdated package; this section calls out the subset whose version
  // this commit actually bumped, so reviewers see what changed without diffing current vs in-range.
  const applied = outdated.filter(wasApplied)
  if (applied.length > 0) {
    lines.push('### ✅ Applied in this PR')
    lines.push('')
    for (const e of applied) {
      lines.push(
        `- \`${e.name}\` \`${e.current}\` → \`${applyVersionPrefix(e.current, e.range)}\` (${sourceLabel(e)})`
      )
    }
    lines.push('')
  } else {
    lines.push('_No upgrades were applied — see the sections below._')
    lines.push('')
  }

  // ---- Upgrades table ----
  lines.push('### Updates')
  lines.push('')
  lines.push('| Package | Current | → In-range | Latest | Type | Applied | Major? | Security |')
  lines.push('|---|---|---|---|---|---|---|---|')
  for (const e of outdated) {
    const major = e.hasMajorUpdate ? '⚠️ yes' : '—'
    const security = securityCell(e)
    const appliedCell = wasApplied(e) ? '✅' : '—'
    lines.push(
      `| \`${escapeCell(e.name)}\` | ${escapeCell(e.current)} | ${escapeCell(applyVersionPrefix(e.current, e.range))} | ` +
        `${escapeCell(e.latest)} | ${escapeCell(sourceLabel(e))} | ${appliedCell} | ${major} | ${security} |`
    )
  }
  lines.push('')

  // ---- Security section (the hook) ----
  const vulnerable = outdated.filter((e) => e.vulnerability)
  if (vulnerable.length > 0) {
    lines.push('### 🔒 Security')
    lines.push('')
    for (const e of vulnerable) {
      const v = e.vulnerability
      lines.push(
        `- **${e.name}** — ${v.count} advisory(ies), highest ${severityBadge(v.highestSeverity)} — ${vulnVerdict(v)}`
      )
      for (const adv of v.advisories) {
        const fix = adv.fixedByRange
          ? 'cleared by in-range bump'
          : adv.fixedByLatest
            ? 'cleared only by major'
            : v.fixUnknown
              ? 'not checked whether an upgrade clears it'
              : 'not cleared by upgrade'
        lines.push(
          `  - [${escapeCell(adv.title)}](${adv.url}) (${severityBadge(adv.severity)}, affects \`${escapeCell(adv.vulnerableVersions)}\`) — ${fix}`
        )
      }
    }
    lines.push('')
  }

  lines.push(...unfixedSection(report))

  // ---- Skipped majors ----
  if (majorOnly.length > 0) {
    lines.push('### ⏭️ Major updates available (not applied)')
    lines.push('')
    lines.push(
      'A new **major** version exists beyond the in-range bump above. Under the default `minor` policy the major jump is **not applied** — review and bump deliberately:'
    )
    lines.push('')
    for (const e of majorOnly) {
      lines.push(`- \`${e.name}\` (current \`${e.current}\`) → **${e.latest}** (${sourceLabel(e)})`)
    }
    lines.push('')
  }

  lines.push(...revertedSection(outdated))
  lines.push(...patchedSection(outdated))
  lines.push(...heldSection(report))

  lines.push('---')
  lines.push('')
  lines.push('🤖 Opened by [inup](https://github.com/donfear/inup). Re-runs update this same PR.')

  return lines.join('\n')
}

export function main({
  argv = process.argv,
  stdin = 0,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  try {
    const report = readInput(argv, stdin)
    stdout.write(`${render(report)}\n`)
  } catch (err) {
    stderr.write(`render-pr-body: ${err}\n`)
    // Fall back to a minimal body so the Action can still open a PR.
    stdout.write('## 📦 Dependency upgrades\n\nSee the diff for upgraded dependencies.\n')
  }
}

export function isDirectRun(argv = process.argv, moduleUrl = import.meta.url) {
  const entry = argv[1]
  return Boolean(entry && moduleUrl === pathToFileURL(entry).href)
}

/* v8 ignore next 3 -- process entrypoint; main() is tested directly */
if (isDirectRun()) {
  main()
}

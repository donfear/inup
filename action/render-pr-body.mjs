/**
 * Render the text of the pull request from an `inup --json` report.
 *
 * Reads the JSON document on argv[2] (a file path) or stdin, and writes GitHub-flavored markdown to
 * stdout. A reviewer decides by this text, so it says what the pull request writes, which known
 * vulnerabilities that closes, and what inup left alone or could not check.
 *
 * Pure Node, no dependencies — runs in the Action via `node`.
 */

import { readFileSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * @typedef {import('../src/features/headless/types').HeadlessReport} HeadlessReport
 * @typedef {import('../src/features/headless/types').HeadlessReportEntry} HeadlessReportEntry
 * @typedef {HeadlessReportEntry & { written?: string }} Entry `written`: the specifier in this PR
 */

/**
 * GitHub takes 65,536 characters, and the step that opens the pull request cuts off the rest, in the
 * middle of a table if need be.
 */
const MAX_CHARACTERS = 65_000

export function readInput(argv = process.argv, stdin = 0) {
  const path = argv[2]
  const raw = path && path !== '-' ? readFileSync(path, 'utf-8') : readFileSync(stdin, 'utf-8')
  return JSON.parse(raw)
}

// ---- Markdown: what is written here, and what is quoted ----

/** Markdown from this file. Any other text comes from a package, a registry or an advisory. */
class Markdown {
  constructor(text) {
    this.text = text
  }
}

/**
 * Markdown with values in it. A string among them is a stranger's, so it is quoted: that way nobody
 * can forget to, and nothing in it is a link, a mention, a heading or another cell of a table.
 */
export function md(strings, ...values) {
  return new Markdown(String.raw({ raw: strings }, ...values.map(show)))
}

function show(value) {
  if (value instanceof Markdown) return value.text
  if (Array.isArray(value)) return value.map(show).join(', ')
  if (typeof value === 'number') return String(value)
  return value === undefined ? '' : codeSpan(String(value))
}

// What a person would not see: control characters, line breaks, zero-width and direction marks. And
// long runs of backticks: GitHub knows no code quotes of more than 80, which a run of 80 would need.
const WRITTEN_OUT = /[\p{C}\p{DI}]|(?! )\p{Z}|`{10,}/gu
const MAX_QUOTE = 500

/** A copy of `codeSpan` in src/shared/untrusted-text.ts, for text of any kind and length. */
function codeSpan(text) {
  const seen = text.replace(WRITTEN_OUT, (found) =>
    Array.from(found, (one) => `\\u{${one.codePointAt(0).toString(16)}}`).join('')
  )
  // Never through the middle of a character that takes two places.
  const cut = seen.slice(0, MAX_QUOTE).replace(/[\ud800-\udbff]$/, '')
  const short = seen.length > MAX_QUOTE ? `${cut}…` : seen
  // Without anything in it there would be no code, only two backticks.
  const line = short.trim() === '' ? JSON.stringify(short) : short
  const longest = Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length))
  const mark = '`'.repeat(longest + 1)
  const space = /^`|`$/.test(line) ? ' ' : ''
  return mark + space + line + space + mark
}

const NOTHING = md``

/** A list in a sentence: the first `limit` values, and how many more there are. */
function listed(values, limit) {
  const shown = Math.max(1, limit)
  const more = values.length - shown
  return more > 0 ? md`${values.slice(0, shown)} and ${more} more` : md`${values}`
}

/** A heading with what belongs to it, or nothing. */
function section(title, lines) {
  return lines.length > 0 ? [title, NOTHING, ...lines, NOTHING] : []
}

/** One line for each of the first `limit` rows. What is cut is not rendered: there can be a lot. */
function bullets(rows, limit, toLine) {
  const lines = rows.slice(0, limit).map(toLine)
  return rows.length <= limit ? lines : [...lines, md`- and **${rows.length - limit}** more`]
}

function table(head, rows, limit, toCells) {
  if (rows.length === 0) return []
  // Of a cell, GitHub reads the `\|` first and what is code second.
  const line = (cells) =>
    new Markdown(`| ${cells.map((cell) => show(cell).replaceAll('|', '\\|')).join(' | ')} |`)
  const lines = [
    line(head.map((title) => new Markdown(title))),
    new Markdown(`|${'---|'.repeat(head.length)}`),
    ...rows.slice(0, limit).map((row) => line(toCells(row))),
  ]
  return rows.length <= limit ? lines : [...lines, NOTHING, md`and **${rows.length - limit}** more`]
}

/** Coarse human age — minutes under an hour, then hours, then days. */
export function formatAge(minutes) {
  if (minutes < 60) return `${minutes}m`
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h`
  return `${Math.floor(minutes / (60 * 24))}d`
}

const age = (minutes) => new Markdown(formatAge(minutes))

const SEVERITIES = {
  info: md`ℹ️ info`,
  low: md`🟡 low`,
  moderate: md`🟠 moderate`,
  high: md`🔴 high`,
  critical: md`🟣 critical`,
}

const severityBadge = (severity) =>
  Object.hasOwn(SEVERITIES, severity) ? SEVERITIES[severity] : severity

/** 0 without a vulnerability, and 1 for a severity that nobody knows. */
const severityRank = (severity) =>
  severity === undefined ? 0 : Object.keys(SEVERITIES).indexOf(severity) + 2

/** A link to an advisory. An address that is not GitHub's could be anything, and is no link. */
function advisoryLink(url) {
  const id = /^https:\/\/github\.com\/advisories\/(GHSA-[a-z\d-]{1,60})$/i.exec(url)?.[1]
  return id && new Markdown(`[${id}](${url})`)
}

// ---- Versions ----

const bareVersion = (specifier) => String(specifier).replace(/^[^\d]+/, '')

/** How far the default target goes, when that is another version. */
const inRange = ({ current, range }) =>
  bareVersion(range) === bareVersion(current) ? undefined : range

/**
 * Whether `to` breaks with `from` by its number: a new major, or a new 0.y or 0.0.z. A copy of
 * `isBreakingUpgrade` in src/shared/versions.ts, for the versions that a report has.
 */
export function isBreaking(from, to) {
  const [a, b] = [from, to].map((version) => bareVersion(version).split(/[.+-]/, 3).map(Number))
  const leftmost = a.findIndex((part) => part > 0)
  const breaking = a.slice(0, leftmost === -1 ? 3 : leftmost + 1)
  const changed = breaking.findIndex((part, i) => part !== b[i])
  return changed !== -1 && b[changed] > a[changed]
}

// ---- Newer versions that inup does not offer ----

/** A copy of `describeNotOffered` in src/shared/offers.ts, with the tag quoted. */
function whyNotOffered({ reason, latestTag, deprecated, inCooldown, majorIgnored }) {
  const why = {
    aboveLatestTag: md`above the registry's latest tag (${latestTag})`,
    deprecated: md`deprecated`,
    prerelease: md`a prerelease`,
    otherChannel: md`a prerelease of another channel`,
    notNewest: md`not the newest version`,
  }
  const reasons = [
    Object.hasOwn(why, reason) ? why[reason] : md`${reason}`,
    ...(inCooldown ? [md`still inside the cooldown`] : []),
    ...(majorIgnored ? [md`held back by \`ignoreMajor\``] : []),
    ...(deprecated && reason !== 'deprecated' ? [md`deprecated`] : []),
  ]
  const last = reasons.pop()
  return reasons.length > 0 ? md`${reasons} and ${last}` : last
}

const notOfferedBecause = (one) => md`inup does not offer it, because it is ${whyNotOffered(one)}`

/** Which version that inup does not offer would do more, if one does. */
function notOfferedFix({ notOfferedFix: fix, count }) {
  return fix && md`${fix.version} ${fixDoes(fix, count)}, but ${notOfferedBecause(fix)}`
}

const RANGE = /^([~^])(\d+)\.(\d+)\.(\d+)(?:[-+][\w.+-]*)?$/

/**
 * Whether a release is newer than what `range` starts at, and within it. Only `^` and `~` are read:
 * of anything else nothing is said.
 */
function isWithin(range, version) {
  const [, sign, ...from] = RANGE.exec(range) ?? []
  const to = version.split(/[.+-]/, 3).map(Number)
  const changed = from.findIndex((part, i) => Number(part) !== to[i])
  if (!sign || changed === -1 || to[changed] < Number(from[changed])) return false
  return sign === '~' ? changed === 2 : !isBreaking(range, version)
}

/**
 * Where only an update outside the range fixes a vulnerability: the lowest version within it that
 * inup does not offer and that has no known advisory. It changes less.
 */
function nearerNote({ current, notOffered = [], advisoriesByVersion: known }) {
  const [nearer] = notOffered
    .filter(({ version }) => isWithin(current, version) && known?.[version]?.length === 0)
    .sort((a, b) => compare(a.version, b.version))
  return nearer ? md`; ${nearer.version} fixes it too, but ${notOfferedBecause(nearer)}` : NOTHING
}

/** The version that `--apply` was after. For `patch` the report doesn't say which one that is. */
function versionTried(entry, target) {
  if (target === 'patch') return undefined
  return target === 'latest' && !entry.majorIgnored ? entry.latest : inRange(entry)
}

/**
 * The outdated packages, each with what this pull request writes for it. Versions of inup that
 * `inup-version` can ask for don't say, but for two of the three targets it can be told.
 *
 * @returns {Entry[]}
 */
function withWritten({ summary, outdated }, target) {
  if (summary.applied !== undefined) return outdated.map((e) => ({ ...e, written: e.applied }))
  return outdated.map((e) => {
    // `--apply` never writes a peer range.
    const isLeft = e.type === 'peerDependencies' || e.heldByPatch || e.revertedByVerify
    const version = isLeft ? undefined : versionTried(e, target)
    const [prefix] = /^\D*/.exec(e.current)
    return { ...e, written: version && prefix + version }
  })
}

// ---- One line for each package, however many files declare it ----

const collator = new Intl.Collator('en', { numeric: true })
/** The same order everywhere, also for texts that the language takes for equal. */
const compare = (a, b) => collator.compare(a, b) || (a < b ? -1 : 1)
const unique = (values) => [...new Set(values.filter((value) => value !== undefined))].sort(compare)

/** Of several the one with the highest rank, and always the same one of equals. */
function worst(values, rank) {
  const ranks = values.map(rank)
  const highest = Math.max(...ranks)
  const equals = values.filter((_, i) => ranks[i] === highest)
  if (equals.length === 1) return equals[0]
  const texts = equals.map((value) => JSON.stringify(value))
  return equals[texts.indexOf(texts.reduce((a, b) => (compare(b, a) < 0 ? b : a)))]
}

function groupBy(values, keyOf) {
  const groups = new Map()
  for (const value of values) {
    const key = JSON.stringify(keyOf(value))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(value)
  }
  return groups
}

/**
 * Entries that say the same are one row, with every range that is declared, and nothing that one of
 * them says is lost. A report has an entry for each file, in an order that differs from run to run,
 * so none of them may speak for the others. The most important rows come first: a long list is cut.
 */
function toRows(entries, sameness) {
  const groups = groupBy(entries, (entry) => [entry.name, ...sameness(entry)])
  const rows = Array.from(groups, ([key, group]) => ({
    key,
    name: group[0].name,
    declared: unique(group.map((entry) => entry.current)),
    entries: group,
    urgency:
      2 * Math.max(...group.map((entry) => severityRank(entry.vulnerability?.highestSeverity))) +
      (group.some(writesBreaking) ? 1 : 0),
  }))
  return rows.sort((a, b) => b.urgency - a.urgency || compare(a.key, b.key))
}

const writesBreaking = ({ current, written }) =>
  written !== undefined && isBreaking(current, written)

/**
 * What makes two outdated entries different: the version they go to, and what became of that. The
 * file does too when it is pnpm-workspace.yaml, and so does being a peer, which is never written.
 */
const sameUpgrade = (e) => [
  e.type === 'peerDependencies',
  e.catalog,
  e.written === undefined ? ['stays', inRange(e)] : bareVersion(e.written),
  e.latest,
  e.heldByPatch,
  e.revertedByVerify,
  e.installFailed,
]

const TYPES = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/** Where a row is declared. A catalog is in pnpm-workspace.yaml, so the diff touches that file. */
function placeOf({ entries }) {
  const types = unique(entries.map((entry) => entry.type)).map((type) =>
    TYPES.includes(type) ? new Markdown(type) : type
  )
  const [{ catalog }] = entries
  return catalog === undefined ? md`${types}` : md`${types} · catalog ${catalog}`
}

// ---- What happens to a vulnerability ----

/** From the best to the worst. */
const FIXED = 0
const RAISED = 1
const IN_RANGE = 2
const BEYOND = 3
const UNKNOWN = 4
const OPEN = 5
const STUCK = 6

const NOT_CONFIRMED = md`declared version raised to one without it, installed version not checked`

/**
 * What this pull request does about a vulnerability of an entry, or else an upgrade on offer. `gone`
 * tells it from the advisories of a version, and `fixedBy` has what the report says of the offers.
 *
 * Only the installed version can say that it is fixed: `overrides`, `resolutions` and a lockfile can
 * keep another one than package.json asks for.
 */
function outcomeOf(entry, { fixedByRange, fixedByLatest }, gone) {
  const { written, installed, range, advisoriesByVersion: known } = entry
  if (written !== undefined) {
    const version = bareVersion(written)
    const isWithout = (one) => known[one] !== undefined && gone(known[one])
    const offered = version === range ? fixedByRange : fixedByLatest
    if (known ? isWithout(version) : offered) {
      if (known?.[installed] === undefined) return RAISED
      return isWithout(installed) ? FIXED : STUCK
    }
  }
  if (fixedByRange) return IN_RANGE
  if (fixedByLatest) return BEYOND
  return entry.vulnerability.fixUnknown ? UNKNOWN : OPEN
}

const bySeverity = ({ vulnerability }) => severityRank(vulnerability.highestSeverity)
const packageOutcome = (entry) =>
  outcomeOf(entry, entry.vulnerability, (advisories) => advisories.length === 0)

/** What a held version does about the `count` advisories of a package. */
function fixDoes({ clears, adds }, count) {
  if (clears === count && !adds) return md`fixes it`
  return adds ? md`fixes ${clears}, has ${adds} of its own` : md`fixes ${clears}`
}

const major = ({ current, latest }) => (isBreaking(current, latest) ? md` (major)` : NOTHING)

/** Whether an entry's vulnerability is gone with this pull request, and if not, what would do it. */
function verdict(entry) {
  const { range, latest, installed, vulnerability } = entry
  const isIgnored = entry.majorIgnored || entry.reason === 'ignoreMajor'
  const { heldFix, ignoredFix, count } = vulnerability
  const outcome = packageOutcome(entry)
  if (outcome === FIXED) return md`🟢 fixed in this PR`
  if (outcome === RAISED) return md`🟡 ${NOT_CONFIRMED}`
  if (outcome === STUCK) return md`🔴 not fixed, the installed ${installed} has it`
  if (outcome === IN_RANGE) return md`🟠 ${range} would fix it`
  const nearer = outcome === BEYOND ? nearerNote(entry) : NOTHING
  const onOffer = vulnerability.notOfferedFix ? md` on offer` : NOTHING
  const beyond = md`${latest} would fix it${major(entry)}${isIgnored ? md`, but \`ignoreMajor\` holds it back` : NOTHING}`
  const found = {
    [BEYOND]: nearer === NOTHING ? md`🟠 only ${beyond}` : md`🟠 ${beyond}${nearer}`,
    [UNKNOWN]: md`⚪ not checked whether an upgrade fixes it`,
    [OPEN]: md`🔴 not fixed by any upgrade${onOffer}`,
  }[outcome]
  const held = heldFix
    ? md`, ${heldFix.version} ${fixDoes(heldFix, count)} but is held by the cooldown`
    : NOTHING
  const ignored = ignoredFix
    ? md`, ${ignoredFix.version} ${fixDoes(ignoredFix, count)} but \`ignoreMajor\` and the cooldown hold it back`
    : NOTHING
  const kept = notOfferedFix(vulnerability)
  return md`${found}${held}${ignored}${kept ? md`, ${kept}` : NOTHING}`
}

/** What a table says about a row's security. A dash means that no vulnerability is known. */
function securityCell({ entries }, limit) {
  const vulnerable = entries.filter((entry) => entry.vulnerability)
  const unchecked = entries.filter((entry) => entry.auditFailed)
  if (vulnerable.length === 0 && unchecked.length === entries.length) return md`not checked`
  const parts = []
  if (vulnerable.length > 0) parts.push(verdict(worst(vulnerable, packageOutcome)))
  if (unchecked.length > 0) {
    parts.push(md`${listed(unique(unchecked.map((entry) => entry.current)), limit)} not checked`)
  }
  return parts.length > 0 ? md`${parts}` : md`—`
}

/** The advisories of all entries, each once, the worst first. */
function advisoriesIn(entries) {
  const found = entries.flatMap((entry) =>
    entry.vulnerability.advisories.map((advisory) => {
      const isGone = (advisories) => !advisories.some(({ id }) => id === advisory.id)
      return { ...advisory, entry, outcome: outcomeOf(entry, advisory, isGone) }
    })
  )
  const each = Array.from(
    groupBy(found, ({ id, title, url }) => [id, title, url]),
    ([key, same]) => ({ key, ...worst(same, (one) => one.outcome) })
  )
  return each.sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity) || compare(a.key, b.key)
  )
}

/** How many advisories the entries have together, and the worst severity. */
function advisoriesFound(entries, advisories) {
  const counts = entries.map((entry) => entry.vulnerability.count)
  const { highestSeverity } = worst(entries, bySeverity).vulnerability
  return md`${Math.max(advisories.length, ...counts)} advisory(ies), highest ${severityBadge(highestSeverity)}`
}

// ---- Warnings, above everything else ----

/** Where a setting of the cooldown is: a flag or a file is code, inup's own config is words. */
const settingPlace = (place) =>
  place === 'the inup config file' ? md`the inup config file` : md`${place}`

// What `takeEarlyHint` in src/shared/cooldown.ts writes: one setting to change, or two.
const SETTING = String.raw`"([^"]*)" to ([\w-]+) in (the inup config file|[^\s"]+)`
const TAKE_EARLY = new RegExp(`^add ${SETTING}(?: and ${SETTING})?$`)

/**
 * How to take a held version now, with code only for what is typed. The words around the names are
 * repeated here, so nothing of the report is outside of a quote. A sentence of another form, as
 * another version of inup may write it, is quoted whole.
 */
function howToTake(sentence) {
  const found = TAKE_EARLY.exec(sentence)
  if (!found) return md`${sentence}`
  const change = ([name, key, place]) => md`${name} to ${key} in ${settingPlace(place)}`
  const second = found[4] === undefined ? NOTHING : md` and ${change(found.slice(4))}`
  return md`add ${change(found.slice(1, 4))}${second}`
}

/** The cooldown in force and who set it: it may be the package manager's, not this Action's input. */
function cooldownLabel({ cooldown }) {
  if (!cooldown) return md`release-age cooldown`
  const { source: set } = cooldown
  const source = set === undefined ? NOTHING : md`, from ${settingPlace(set)}`
  return md`release-age cooldown (${age(cooldown.minimumReleaseAge)}${source})`
}

/**
 * A warning when the configured cooldown could not act at all.
 *
 * The policy fails open on missing publish times, so a registry that doesn't expose `time`
 * produces an empty held list — indistinguishable from "every version is old enough". In CI
 * nobody reads stderr, so the PR body is the only place a reviewer would ever learn that the
 * supply-chain guard they configured did nothing.
 */
function cooldownWarning(report) {
  const { cooldown } = report
  if (!cooldown || cooldown.publishTimesAvailable) return []
  return [
    md`> [!WARNING]`,
    md`> The ${cooldownLabel(report)} had **no effect** on this run: the registry returned no publish times.`,
    md`> Every version was treated as eligible.`,
    NOTHING,
  ]
}

/**
 * Known vulnerabilities whose fix exists and only waits for the cooldown: inup did not apply these,
 * and nothing in the diff says so.
 */
function heldFixWarning(report, limit) {
  const held = (report.heldByCooldown ?? []).filter((entry) => entry.vulnerability?.heldFix)
  if (held.length === 0) return []
  const rows = toRows(held, ({ vulnerability: { heldFix, ignoredFix, notOfferedFix } }) => [
    heldFix.version,
    heldFix.takeEarly,
    ignoredFix?.version,
    notOfferedFix?.version,
  ])
  const line = ({ name, declared, entries }) => {
    const { vulnerability, count: versions } = worst(
      entries,
      (entry) => bySeverity(entry) + entry.vulnerability.count / 1e6
    )
    const { count, highestSeverity, heldFix } = vulnerability
    const { version, clears, adds, ageMinutes, eligibleInMinutes, takeEarly } = heldFix
    const some = clears === count && !adds ? NOTHING : md`, ${fixDoes(heldFix, count)}`
    const left = eligibleInMinutes > 0 ? md`, ${age(eligibleInMinutes)} left` : NOTHING
    const more = versions > 1 ? md` (+${versions - 1} more held)` : NOTHING
    return md`- ${name} ${listed(declared, limit)} → **${version}** — ${count} advisory(ies)${some}, highest ${severityBadge(highestSeverity)}, published ${age(ageMinutes)} ago${left}${more}. To take it now: ${howToTake(takeEarly)}.${beyondNote(vulnerability)}`
  }
  return caution(
    md`The ${cooldownLabel(report)} holds back the fix for a known vulnerability. It is **not applied**.`,
    bullets(rows, limit, line)
  )
}

const caution = (what, lines) => [
  md`> [!CAUTION]`,
  md`> ${what}`,
  md`>`,
  ...lines.map((line) => md`> ${line}`),
  NOTHING,
]

/** A vulnerable version that is itself inside the cooldown, and that nothing fixes. */
const isFreshVulnerable = (e) => Boolean(e.installedInCooldown && !e.vulnerability.heldFix)

/** A sentence about the version that would do more, if waiting doesn't bring it. */
function beyondNote(vulnerability) {
  const { ignoredFix, count } = vulnerability
  if (ignoredFix) {
    return md` **${ignoredFix.version}** ${fixDoes(ignoredFix, count)}, but \`ignoreMajor\` and the cooldown hold it back.`
  }
  const kept = notOfferedFix(vulnerability)
  return kept ? md` ${kept}.` : NOTHING
}

/** What is known of the versions that the config or the cooldown keeps out. */
function verdictOnNewer(entry) {
  const { reason, latest, heldByCooldown: held, vulnerability } = entry
  if (reason === 'ignoreMajor') {
    return md` **${latest}** fixes it, but \`ignoreMajor\` holds it back${nearerNote(entry)}.`
  }
  if (vulnerability.ignoredFix || vulnerability.notOfferedFix) return beyondNote(vulnerability)
  if (!held) return NOTHING
  return reason === 'notChecked'
    ? md` Whether **${held.version}**, which is held back, fixes it was not checked.`
    : md` **${held.version}**, which is held back, does not fix it.`
}

/**
 * Known vulnerabilities in installed versions that are themselves inside the cooldown, without a
 * fix: a bad release that got in. No upgrade helps.
 */
function freshVulnerableWarning(report, limit) {
  const fresh = (report.vulnerableWithoutUpdate ?? []).filter(isFreshVulnerable)
  if (fresh.length === 0) return []
  const rows = toRows(fresh, (e) => [show(verdictOnNewer(e)), e.installedInCooldown.publishedAt])
  const line = ({ name, declared, entries }) => {
    const advisories = advisoriesIn(entries)
    const { ageMinutes } = entries[0].installedInCooldown
    return md`- ${name} ${listed(declared, limit)} — ${advisoriesFound(entries, advisories)}${links(advisories, limit)}, published ${age(ageMinutes)} ago.${verdictOnNewer(entries[0])}`
  }
  return caution(
    md`No upgrade on offer fixes a known vulnerability in a version that is itself inside the ${cooldownLabel(report)}. Consider an older version until there is a fix.`,
    bullets(rows, limit, line)
  )
}

function links(advisories, limit) {
  const found = advisories.flatMap(({ url }) => advisoryLink(url) ?? [])
  return found.length > 0 ? md`: ${listed(found, limit)}` : NOTHING
}

/**
 * A warning about each thing that inup could not find out. Without it a package that nobody could
 * look up is missing from this text just like one that is up to date, run after run, once a token
 * has expired. Older versions of inup don't write some of the lists.
 */
function uncheckedWarnings(report, root) {
  const warning = (names, what) =>
    names.length > 0
      ? [md`> [!WARNING]`, md`> **${names.length}** ${what(listed(names, 5))}`, NOTHING]
      : []
  const shown = (absolute) => {
    const path = relative(root, absolute)
    const isOutside = path.startsWith('..') || isAbsolute(path)
    return isOutside ? absolute : path.split(sep).join('/') || '.'
  }
  const files = (report.unreadable ?? []).map(({ packageJsonPath }) => shown(packageJsonPath))
  // Mostly package.json files, but the pnpm catalogs have one of their own.
  const isCatalogFile = (file) => file.endsWith('pnpm-workspace.yaml')
  const kind = files.some(isCatalogFile) ? NOTHING : md`package.json `
  const folders = (report.unreadableFolders ?? []).map(({ path }) => shown(path))
  // No alarm: a range is mostly there on purpose. Under peerDependencies it says what a library
  // works with, so only a `catalog:` reference that leads nowhere is named there.
  const isWorthSaying = ({ type, current }) =>
    type !== 'peerDependencies' || String(current).startsWith('catalog:')
  const skipped = unique((report.skipped ?? []).filter(isWorthSaying).map(({ name }) => name))
  const note =
    skipped.length > 0
      ? [
          md`Not checked for updates, **${skipped.length}** package(s): ${listed(skipped, 5)}. inup leaves what they declare as written, such as a range or a \`catalog:\` reference without an entry.`,
          NOTHING,
        ]
      : []
  return [
    ...warning(
      unique((report.failed ?? []).map(({ name }) => name)),
      (names) =>
        md`package(s) could not be looked up, so their updates are missing here: ${names}. Often a registry token is missing or has expired.`
    ),
    ...warning(
      unique(files),
      (names) =>
        md`${kind}file(s) could not be read, so nothing they declare was checked: ${names}. The log of the workflow run has the reason.`
    ),
    ...warning(
      unique(folders),
      (names) =>
        md`folder(s) could not be opened, so packages in them were not checked: ${names}. The log of the workflow run has the reason.`
    ),
    ...warning(
      notAudited(report),
      (names) =>
        md`package(s) could not be checked for known vulnerabilities, because the request to their registry failed: ${names}. They may have some. The log of the workflow run has the reason.`
    ),
    ...note,
  ]
}

function notAudited({ outdated, heldByCooldown = [], unaudited = [] }) {
  // Older versions of inup only mark the entries.
  const marked = [...outdated, ...heldByCooldown].filter((entry) => entry.auditFailed)
  const names = unaudited.flatMap(({ packages }) => packages)
  return unique([...marked.map(({ name }) => name), ...names])
}

// ---- Sections ----

/** The change itself, so that nobody has to work out from the table what the diff has. */
function appliedSection(outdated, isTold, limit) {
  if (!isTold) {
    return [
      md`_This version of inup does not say which patch releases it wrote. The diff shows them._`,
      NOTHING,
    ]
  }
  const rows = toRows(
    outdated.filter((entry) => entry.written !== undefined),
    sameUpgrade
  )
  if (rows.length === 0) {
    return [md`_No upgrades were applied — see the sections below._`, NOTHING]
  }
  const line = (row) => {
    const { name, declared, entries } = row
    const written = unique(entries.map((entry) => entry.written))
    const breaking = unique(entries.filter(writesBreaking).map((entry) => entry.current))
    const from = breaking.length < declared.length ? md` for ${listed(breaking, limit)}` : NOTHING
    const note = breaking.length > 0 ? md` — ⚠️ **major**${from}` : NOTHING
    return md`- ${name} ${listed(declared, limit)} → ${listed(written, limit)} (${placeOf(row)})${note}`
  }
  return section(md`### ✅ Applied in this PR`, bullets(rows, limit, line))
}

function updatesSection(outdated, isTold, limit) {
  const cells = (row) => {
    const { name, declared, entries } = row
    const [{ latest }] = entries
    const isIgnored = entries.some((entry) => entry.majorIgnored)
    const allowed = unique(entries.map(inRange))
    const written = unique(entries.map((entry) => entry.written))
    const isMajor = entries.some((entry) => isBreaking(entry.current, latest))
    const applied = isTold ? md`—` : md`see the diff`
    return [
      name,
      listed(declared, limit),
      allowed.length > 0 ? listed(allowed, limit) : md`—`,
      latest,
      placeOf(row),
      written.length > 0 ? md`✅ ${listed(written, limit)}` : applied,
      isMajor ? (isIgnored ? md`held by \`ignoreMajor\`` : md`⚠️ yes`) : md`—`,
      securityCell(row, limit),
    ]
  }
  const head = [
    ...['Package', 'Current', 'Small update', 'Latest'],
    ...['Type', 'Applied', 'Major?', 'Security'],
  ]
  return section(md`### Updates`, table(head, toRows(outdated, sameUpgrade), limit, cells))
}

function securitySection(outdated, limit) {
  const vulnerable = outdated.filter((entry) => entry.vulnerability)
  const line = ({ name, declared, entries }) => {
    const advisories = advisoriesIn(entries)
    const item = (advisory) => {
      const { title, url, severity, vulnerableVersions } = advisory
      return md`  - ${title} (${advisoryLink(url) ?? url}, ${severityBadge(severity)}, affects ${vulnerableVersions}) — ${advisoryVerdict(advisory)}`
    }
    const nested = bullets(advisories, limit, item).map((one, i) =>
      i < limit ? one : md`  ${one}`
    )
    const first = md`- ${name} ${listed(declared, limit)} — ${advisoriesFound(entries, advisories)} — ${verdict(worst(entries, packageOutcome))}`
    return new Markdown([first, ...nested].map(show).join('\n'))
  }
  const rows = toRows(vulnerable, sameUpgrade)
  return section(md`### 🔒 Security`, bullets(rows, limit, line))
}

function advisoryVerdict({ outcome, entry }) {
  return {
    [FIXED]: md`cleared in this PR`,
    [RAISED]: NOT_CONFIRMED,
    [STUCK]: md`not cleared, the installed ${entry.installed} has it`,
    [IN_RANGE]: md`${entry.range} would clear it`,
    [BEYOND]: md`${nearerNote(entry) === NOTHING ? md`only ` : NOTHING}${entry.latest} would clear it${major(entry)}`,
    [UNKNOWN]: md`not checked whether an upgrade clears it`,
    [OPEN]: md`not cleared by any upgrade${entry.vulnerability.notOfferedFix ? md` on offer` : NOTHING}`,
  }[outcome]
}

/**
 * Known vulnerabilities that stay, because there is nothing to upgrade to. A fix that waits for the
 * cooldown, and a version that is itself inside it, are in the warnings at the top.
 */
function unfixedSection(report, limit) {
  const why = (entry) => {
    const { reason, latest, vulnerability } = entry
    const { ignoredFix, count } = vulnerability
    if (reason === 'ignoreMajor') {
      return md`${latest} fixes it, \`ignoreMajor\` holds it back${nearerNote(entry)}`
    }
    if (reason === 'ignoreMajorAndCooldown') {
      return md`${ignoredFix.version} ${fixDoes(ignoredFix, count)}, \`ignoreMajor\` and the cooldown hold it back`
    }
    if (reason === 'notChecked') return md`not checked whether a version fixes it`
    if (reason === 'notOffered') return notOfferedFix(vulnerability)
    return md`no version on offer fixes it`
  }
  const open = (report.vulnerableWithoutUpdate ?? []).filter(
    (e) => !e.vulnerability.heldFix && !e.installedInCooldown
  )
  const rows = toRows(open, (e) => [show(why(e))])
  const cells = ({ name, declared, entries }) => {
    const advisories = advisoriesIn(entries)
    const found = md`${advisoriesFound(entries, advisories)}${links(advisories, limit)}`
    return [name, listed(declared, limit), found, why(entries[0])]
  }
  return section(
    md`### 🔓 Known vulnerabilities without an upgrade`,
    table(['Package', 'Current', 'Vulnerability', 'Why'], rows, limit, cells)
  )
}

/**
 * What is further than the default target goes, and not in this pull request. That is not the same as
 * outside of the declared range: `>=1.0.0` has every major in it, and an exact version nothing newer.
 */
function beyondSection(outdated, target, limit) {
  const isNamedBelow = (e) => (e.heldByPatch || e.revertedByVerify) && target === 'latest'
  const beyond = outdated.filter(
    (e) => e.hasMajorUpdate && bareVersion(e.written ?? '') !== e.latest && !isNamedBelow(e)
  )
  if (beyond.length === 0) return []
  const line = (row) => {
    const [{ latest }] = row.entries
    const isMajor = row.entries.some((entry) => isBreaking(entry.current, latest))
    return md`- ${row.name} (current ${listed(row.declared, limit)}) → **${latest}** (${placeOf(row)})${isMajor ? md` — ⚠️ **major**` : NOTHING}`
  }
  return section(md`### ⏭️ Bigger updates than inup makes by default (not applied)`, [
    md`These are **not in this PR**. Review them and bump deliberately:`,
    NOTHING,
    ...bullets(toRows(beyond, sameUpgrade), limit, line),
  ])
}

/**
 * Upgrades `--verify` put back, because the verify command (from `.inuprc`) or already the install
 * failed with them. Listed so the reviewer knows the update exists and what it needs to land.
 */
function revertedSection(outdated, target, limit) {
  const reverted = outdated.filter((entry) => entry.revertedByVerify)
  const part = (entries, title, reason, when) => {
    if (entries.length === 0) return []
    return section(md`### ↩️ Reverted: ${title}`, [
      md`${reason}, so inup put them back and they are **not in this PR**. Upgrade them by hand ${when}.`,
      NOTHING,
      ...leftTable(['Package', 'Current', 'Tried'], entries, target, limit),
    ])
  }
  const failing = reverted.filter((entry) => !entry.installFailed)
  const command = failing[0]?.revertedByVerify
  return [
    ...part(
      failing,
      md`fails ${command}`,
      md`With these upgrades ${command} fails`,
      md`once your code is ready for them`
    ),
    ...part(
      reverted.filter((entry) => entry.installFailed),
      md`the install fails`,
      md`With these upgrades the install fails`,
      md`once you know why: often a peer range or an engine rules them out`
    ),
  ]
}

/** Upgrades that were meant to be in this pull request, with the version that was meant. */
function leftTable(head, entries, target, limit) {
  const cells = ({ name, declared, entries: same }) => {
    const tried = unique(same.map((entry) => versionTried(entry, target)))
    const version = tried.length > 0 ? listed(tried, limit) : md`the newest patch release`
    const patch = same[0].heldByPatch
    return [name, listed(declared, limit), version, ...(patch === undefined ? [] : [patch])]
  }
  return table(head, toRows(entries, sameUpgrade), limit, cells)
}

/**
 * Packages `--apply` left alone because a pnpm patch is pinned to the installed version.
 *
 * pnpm refuses to install when a patch matches no package, so these are never part of the PR.
 * Listed so the reviewer knows the update exists and is theirs to do by hand.
 */
function patchedSection(outdated, target, limit) {
  const held = outdated.filter((entry) => entry.heldByPatch)
  if (held.length === 0) return []
  return section(md`### 🩹 Held by pnpm patch (not applied)`, [
    md`These packages have a pnpm patch pinned to the installed version. Upgrading would leave the patch unused, which pnpm refuses to install, so they are **never upgraded automatically**. Upgrade them by hand and re-create the patch with \`pnpm patch\`.`,
    NOTHING,
    ...leftTable(['Package', 'Current', 'Available', 'Patch'], held, target, limit),
  ])
}

/**
 * The release-age cooldown section: versions that exist but were deliberately withheld. Those of a
 * package in one of the warnings at the top are named there.
 *
 * Rendered even when nothing else was upgraded. A cooldown that silently skips a version is
 * indistinguishable from being up to date, which would let a reviewer conclude there is
 * nothing newer — the opposite of what a supply-chain control should communicate.
 */
function heldSection(report, outdated, limit) {
  const withoutUpdate = report.vulnerableWithoutUpdate ?? []
  const key = ({ name, current, packageJsonPath, type }) =>
    JSON.stringify([name, current, packageJsonPath, type])
  const warned = new Set(withoutUpdate.filter(isFreshVulnerable).map(key))
  // What became of the same declaration: this pull request may fix what the held version would.
  const others = new Map([...withoutUpdate, ...outdated].map((entry) => [key(entry), entry]))
  const held = (report.heldByCooldown ?? [])
    .filter((entry) => !entry.vulnerability?.heldFix && !warned.has(key(entry)))
    .map((entry) => ({ ...others.get(key(entry)), ...entry }))
  if (held.length === 0) return []

  const rows = toRows(held, ({ version }) => [version])
  const cells = (row) => {
    const [{ name, version, ageMinutes, eligibleInMinutes }] = row.entries
    return [
      name,
      version,
      md`${age(ageMinutes)} ago`,
      eligibleInMinutes > 0 ? age(eligibleInMinutes) : md`next run`,
      Math.max(...row.entries.map((entry) => entry.count)),
      securityCell(row, limit),
    ]
  }
  const head = ['Package', 'Held version', 'Published', 'Clears in', 'Versions held', 'Security']
  return section(md`### ⏳ Held by release-age cooldown`, [
    md`A newer version exists but is still inside the ${cooldownLabel(report)}, so it was **not** applied. Freshly published versions are the ones most likely to be a compromised release nobody has caught yet.`,
    NOTHING,
    ...table(head, rows, limit, cells),
  ])
}

/** One line for each version that is left out, however many files declare the package. */
function notOfferedSection({ notOffered = [] }, limit) {
  const message = ({ deprecated }) => (deprecated ? md`: ${deprecated}` : NOTHING)
  const reason = (one) => md`${whyNotOffered(one)}${message(one)}`
  const rows = toRows(notOffered, (one) => [one.version, show(reason(one))])
  const line = ({ name, declared, entries: [one] }) =>
    md`- ${name} ${one.version} (current ${listed(declared, limit)}): ${reason(one)}`
  return section(md`### 🚫 Newer versions that inup does not offer`, bullets(rows, limit, line))
}

/**
 * The numbers are those of `summary`, which counts every place that declares a package, like the
 * Action's outputs. So they are the same here, in the log and for whoever reads the report.
 */
function headline({ summary, vulnerableWithoutUpdate = [] }, outdated, isTold) {
  const names = new Set(outdated.map((entry) => entry.name)).size
  const inAll = names === summary.outdated ? NOTHING : md` (**${names}** different package(s))`
  const written = outdated.filter((entry) => entry.written !== undefined)
  const fixed = written.filter((entry) => entry.vulnerability && packageOutcome(entry) === FIXED)
  const known = [
    ...(fixed.length > 0 ? [md`**${fixed.length}** fixed in this PR`] : []),
    ...(vulnerableWithoutUpdate.length > 0
      ? [md`**${vulnerableWithoutUpdate.length}** without an upgrade`]
      : []),
  ]
  const open = known.length > 0 ? md` (${known})` : NOTHING
  const facts = [
    md`**${summary.outdated}** outdated${inAll}`,
    ...(isTold ? [md`**${written.length}** upgraded in this PR`] : []),
    md`**${summary.major}** with a bigger update than inup makes by default`,
    // null: nothing was checked, so there is no number to give.
    summary.vulnerable === null
      ? md`not checked for known vulnerabilities`
      : md`**${summary.vulnerable}** with a known vulnerability${open}`,
  ]
  return md`Scanned **${summary.total}** declared dependencies: ${facts}.`
}

function stateOfNothing(report, unchecked) {
  if (report.heldByCooldown?.length > 0) {
    return md`No upgrades were applied, but the cooldown is holding versions back.`
  }
  const isOpen = report.vulnerableWithoutUpdate?.length > 0 || report.notOffered?.length > 0
  return isOpen || unchecked.length > 0
    ? md`No upgrades were found.`
    : md`Everything is up to date. 🎉`
}

/**
 * @param {HeadlessReport} report
 * @param {{ target?: string, root?: string }} [options] What the Action ran inup with, and the
 *   directory that paths are shown relative to.
 */
export function render(report, { target = 'minor', root = process.cwd() } = {}) {
  const outdated = withWritten(report, target)
  const isTold = report.summary.applied !== undefined || target !== 'patch'
  const unchecked = uncheckedWarnings(report, root)

  /** All of it, with at most `limit` entries in each list. */
  const compose = (limit) =>
    [
      md`## 📦 Dependency upgrades`,
      NOTHING,
      headline(report, outdated, isTold),
      NOTHING,
      ...(limit === Number.POSITIVE_INFINITY
        ? []
        : [
            md`> [!NOTE]`,
            md`> GitHub limits the length of this text, so each list ends after **${limit}** entries, the most important first. The diff has every change, and \`npx inup\` shows what is left.`,
            NOTHING,
          ]),
      ...cooldownWarning(report),
      ...heldFixWarning(report, limit),
      ...freshVulnerableWarning(report, limit),
      ...unchecked,
      ...(outdated.length > 0
        ? appliedSection(outdated, isTold, limit)
        : [stateOfNothing(report, unchecked), NOTHING]),
      ...updatesSection(outdated, isTold, limit),
      ...securitySection(outdated, limit),
      ...unfixedSection(report, limit),
      ...beyondSection(outdated, target, limit),
      ...revertedSection(outdated, target, limit),
      ...patchedSection(outdated, target, limit),
      ...heldSection(report, outdated, limit),
      ...notOfferedSection(report, limit),
      ...(report.ignored?.length > 0
        ? [
            md`Not checked, because the config ignores them: ${listed(unique(report.ignored), 5)}.`,
            NOTHING,
          ]
        : []),
      md`---`,
      NOTHING,
      md`🤖 Opened by [inup](https://github.com/donfear/inup). Re-runs update this same PR.`,
    ]
      .map(show)
      .join('\n')

  const whole = compose(Number.POSITIVE_INFINITY)
  if (whole.length <= MAX_CHARACTERS) return whole
  // As much as fits. From below, because a short text takes no time and one of everything does.
  const isShort = (limit) => compose(limit).length <= MAX_CHARACTERS
  let [fits, tooMany] = [0, 1]
  while (isShort(tooMany)) [fits, tooMany] = [tooMany, 2 * tooMany]
  while (tooMany - fits > 1) {
    const middle = (fits + tooMany) / 2
    if (isShort(middle)) fits = middle
    else tooMany = middle
  }
  return compose(fits)
}

export function main({
  argv = process.argv,
  stdin = 0,
  stdout = process.stdout,
  stderr = process.stderr,
  target = process.env.TARGET,
} = {}) {
  try {
    const report = readInput(argv, stdin)
    stdout.write(`${render(report, { target })}\n`)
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

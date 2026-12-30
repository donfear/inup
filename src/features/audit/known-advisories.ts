import type { AskedAhead, Question } from './asked-ahead'
import { auditVersionFor } from './audit-version'
import { type AuditFailure, type AuditPackageInput, auditKey } from './per-version-audit'
import { worstFirst } from './severity'
import { isAffected } from './upgrade-clears'
import {
  fetchVulnerabilities,
  type PackageVulnerabilities,
  type VulnerabilityInfo,
} from './vulnerability-checker'

/** Everything the registry said about one package. */
interface KnownPackage {
  /** By address and title, each with all the affected ranges that came up so far. */
  advisories: Map<string, VulnerabilityInfo>
  /** For each declared specifier, the keys of the advisories the registry gave for it alone. */
  declared: Map<string, string[]>
  /** The versions the registry was asked about. */
  versions: Set<string>
  /** Which advisories affect a version, for those that were looked at. Empty after news. */
  affecting: Map<string, VulnerabilityInfo[]>
  /** The advisory ids it gave for the declared versions. */
  ids: Set<number>
}

/**
 * What the registries know about the versions they were asked about. npm answers with the
 * advisories that match one of those versions, and of an advisory for several release lines with
 * the matching line only. So a version nobody asked about is unknown, not clean, however much is
 * known about its package.
 */
export class KnownAdvisories {
  private readonly packages = new Map<string, KnownPackage>()

  /** `declared` are the versions that were checked, `found` what came of it, by `auditKey`. */
  constructor(
    declared: Iterable<AuditPackageInput> = [],
    found: ReadonlyMap<string, PackageVulnerabilities> = new Map()
  ) {
    for (const { name, version } of declared) {
      const concrete = auditVersionFor(version)
      if (!concrete) continue
      let known = this.packages.get(name)
      if (!known) {
        known = {
          advisories: new Map(),
          declared: new Map(),
          versions: new Set(),
          affecting: new Map(),
          ids: new Set(),
        }
        this.packages.set(name, known)
      }
      const advisories = found.get(auditKey(name, version))?.vulnerabilities ?? []
      known.versions.add(concrete)
      known.declared.set(version, learn(known, advisories))
      for (const { id } of advisories) known.ids.add(id)
    }
  }

  /** The advisories that affect a version, the worst first. Undefined when nobody was asked. */
  of(name: string, version: string): VulnerabilityInfo[] | undefined {
    const known = this.packages.get(name)
    // Nothing was asked about, as with --no-audit: there is no version to work out.
    if (!known) return undefined
    const declared = known.declared.get(version)
    if (declared) return declared.map((key) => known.advisories.get(key) as VulnerabilityInfo)
    const concrete = auditVersionFor(version)
    if (!concrete || !known.versions.has(concrete)) return undefined
    let affecting = known.affecting.get(concrete)
    if (!affecting) {
      affecting = [...known.advisories.values()]
        .filter((advisory) => isAffected(concrete, advisory.vulnerable_versions))
        .sort(worstFirst)
      known.affecting.set(concrete, affecting)
    }
    return affecting
  }

  /**
   * Asks about the versions that are not known yet, in one request for each registry, and in none
   * when there is nothing to ask. Packages whose registry already failed are not asked about again.
   * Never rejects: what a registry didn't answer stays unknown and is reported through `onFailure`.
   * What `ahead` already has the answer to is not asked again. Returns what had to be known.
   */
  async ask(
    questions: Iterable<{ name: string; versions: string[] }>,
    onFailure: (failure: AuditFailure) => void = () => undefined,
    { signal, ahead }: { signal?: AbortSignal; ahead?: AskedAhead } = {}
  ): Promise<Question> {
    const open = this.open(questions)
    const packages = this.bodies(open)
    if (open.size === 0) return packages

    const expected = new Map(
      Array.from(open.keys(), (name) => [name, (this.packages.get(name) as KnownPackage).ids])
    )
    const early = await answeredAhead(ahead, packages, expected)
    const unanswered = new Map([...packages].filter(([name]) => !early.has(name)))
    const found = new Map<string, PackageVulnerabilities>()
    for (const [name, one] of early) if (one) found.set(name, one)

    const failed = new Set<string>()
    const answered = await fetchVulnerabilities(unanswered, {
      expected,
      signal,
      onFailure: ({ registry, packages: names, message }) => {
        for (const name of names) failed.add(name)
        const versionsOf = (name: string) =>
          Array.from(open.get(name) as Set<string>, (version) => ({ name, version }))
        onFailure({ registry, packages: names.flatMap(versionsOf), message })
      },
    })
    for (const [name, one] of answered) found.set(name, one)

    for (const [name, asked] of open) {
      if (failed.has(name)) continue
      const known = this.packages.get(name) as KnownPackage
      for (const version of asked) known.versions.add(version)
      learn(known, found.get(name)?.vulnerabilities ?? [])
    }
    return packages
  }

  /** What `ask` would send for these questions, as things are known now. */
  question(questions: Iterable<{ name: string; versions: string[] }>): Question {
    return this.bodies(this.open(questions))
  }

  /** The versions in these questions that nobody was asked about, by package. */
  private open(
    questions: Iterable<{ name: string; versions: string[] }>
  ): Map<string, Set<string>> {
    const open = new Map<string, Set<string>>()
    for (const { name, versions } of questions) {
      const known = this.packages.get(name)
      if (!known) continue
      for (const version of versions) {
        const concrete = auditVersionFor(version)
        if (!concrete || known.versions.has(concrete)) continue
        open.set(name, (open.get(name) ?? new Set()).add(concrete))
      }
    }
    return open
  }

  private bodies(open: ReadonlyMap<string, Set<string>>): Question {
    return new Map(Array.from(open, ([name, asked]) => [name, this.body(name, asked)]))
  }

  /**
   * The versions to send for a package. With them go the declared ones that are known to be
   * vulnerable: when their advisories don't come back, the registry looked at one version of the
   * list only, and says nothing about the others. They stand between the new versions, so that it
   * shows whether that was the first or the last.
   */
  private body(name: string, asked: Set<string>): string[] {
    const { declared, ids } = this.packages.get(name) as KnownPackage
    if (ids.size === 0) return [...asked]
    const vulnerable = [...declared].flatMap(([specifier, keys]) =>
      keys.length > 0 ? (auditVersionFor(specifier) as string) : []
    )
    const [first] = asked
    return [...asked, ...new Set(vulnerable), first]
  }
}

/**
 * What was asked ahead of exactly these questions, by package; `undefined` where the answer is that
 * nothing is known against it. As of any answer, one without the advisories of the declared versions
 * says nothing: such a registry does not answer as expected, and then all of it is asked now.
 */
async function answeredAhead(
  ahead: AskedAhead | undefined,
  packages: Question,
  expected: ReadonlyMap<string, ReadonlySet<number>>
): Promise<Map<string, PackageVulnerabilities | undefined>> {
  const answers = new Map<string, PackageVulnerabilities | undefined>()
  for (const [name, versions] of packages) {
    const early = await ahead?.answer(name, versions)
    if (!early) continue
    const ids = new Set(early.found?.vulnerabilities.map(({ id }) => id))
    if (![...(expected.get(name) as ReadonlySet<number>)].every((id) => ids.has(id))) {
      return new Map()
    }
    answers.set(name, early.found)
  }
  return answers
}

/** Adds advisories to what is known of a package, and returns their keys. */
function learn(known: KnownPackage, advisories: VulnerabilityInfo[]): string[] {
  const keys = new Set<string>()
  if (advisories.length > 0) known.affecting.clear()
  for (const advisory of advisories) {
    // Its id differs for each release line, and so does its range.
    const key = `${advisory.url}\n${advisory.title}`
    keys.add(key)
    const before = known.advisories.get(key)
    if (!before) {
      known.advisories.set(key, advisory)
      continue
    }
    const ranges = [before, advisory].flatMap((one) => one.vulnerable_versions.split(/\s*\|\|\s*/))
    known.advisories.set(key, { ...before, vulnerable_versions: [...new Set(ranges)].join(' || ') })
  }
  return [...keys]
}

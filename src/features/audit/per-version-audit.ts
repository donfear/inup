import {
  fetchVulnerabilities,
  type PackageVulnerabilities,
  type RegistryAuditFailure,
} from './vulnerability-checker'

/** A registry whose advisory request failed, with the (name, declared version) pairs it held. */
export interface AuditFailure {
  registry: string | null
  packages: AuditPackageInput[]
  message: string
}

export interface AuditPackageInput {
  name: string
  version: string
}

/**
 * Audit results belong to a declared version, not to a package name: a monorepo can declare
 * lodash@^3 in one workspace and lodash@^4 in another, and each must get its own advisories.
 */
export function auditKey(name: string, version: string): string {
  return `${name}@${version}`
}

/**
 * Advisories for every (name, declared version) pair, keyed by `auditKey`. The bulk endpoint takes
 * one version per name, so the pairs go out in rounds with unique names: a single request when no
 * name repeats, one more per extra version of the most-duplicated name. Never rejects: a failed
 * registry keeps the others' results and is reported through `onFailure` by the keys it held: once
 * for each reason, not for each round, after the last answer.
 */
export async function fetchVulnerabilitiesPerVersion(
  packages: AuditPackageInput[],
  {
    onFailure,
    signal,
    askAgain,
  }: {
    onFailure?: (failure: AuditFailure) => void
    signal?: AbortSignal
    askAgain?: boolean
  } = {}
): Promise<Map<string, PackageVulnerabilities>> {
  const rounds: Array<Map<string, string>> = []
  for (const { name, version } of packages) {
    if (rounds.some((round) => round.get(name) === version)) continue
    const round = rounds.find((candidate) => !candidate.has(name))
    if (round) round.set(name, version)
    else rounds.push(new Map([[name, version]]))
  }

  const failedInRound = rounds.map((): RegistryAuditFailure[] => [])
  const responses = await Promise.all(
    rounds.map((round, index) =>
      fetchVulnerabilities(round, {
        signal,
        askAgain,
        onFailure: (failure) => failedInRound[index].push(failure),
      })
    )
  )

  const failures = new Map<string, AuditFailure>()
  rounds.forEach((round, index) => {
    for (const { registry, packages: names, message } of failedInRound[index]) {
      const key = `${registry} ${message}`
      const failure = failures.get(key) ?? { registry, packages: [], message }
      for (const name of names) failure.packages.push({ name, version: round.get(name) as string })
      failures.set(key, failure)
    }
  })
  for (const failure of failures.values()) onFailure?.(failure)

  const results = new Map<string, PackageVulnerabilities>()
  rounds.forEach((round, index) => {
    for (const [name, version] of round) {
      const found = responses[index].get(name)
      if (found) results.set(auditKey(name, version), found)
    }
  })
  return results
}

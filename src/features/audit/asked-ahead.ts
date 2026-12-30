import { debugLog } from '../../shared/debug-logger'
import { readKept, writeKept } from '../../shared/http/etag-store'
import { registryTargetFor } from '../../shared/registry/registry-config'
import { auditVersionFor } from './audit-version'
import type { AuditPackageInput } from './per-version-audit'
import { fetchVulnerabilities, type PackageVulnerabilities } from './vulnerability-checker'

/** The versions of each package that one request asks about, as it sends them. */
export type Question = ReadonlyMap<string, string[]>

/** What is kept of a question: each package with the registry it was put to, and the versions. */
type Kept = [name: string, registry: string, versions: string[]]

interface Sent {
  question: Question
  answers: Promise<{ found: Map<string, PackageVulnerabilities>; failed: Set<string> }>
}

function registryOf(name: string): string | undefined {
  const target = registryTargetFor(name)
  return target ? `${target.origin}${target.pathPrefix}` : undefined
}

const isVersion = (value: unknown) => typeof value === 'string' && auditVersionFor(value) === value

const isKept = (entry: unknown): entry is Kept =>
  Array.isArray(entry) &&
  typeof entry[0] === 'string' &&
  typeof entry[1] === 'string' &&
  Array.isArray(entry[2]) &&
  entry[2].length > 0 &&
  entry[2].every(isVersion)

/** The questions in a cache entry. None of them when anything about it is not as it was written. */
function questionsIn(entry: unknown): Kept[][] {
  const rounds = (entry as { rounds?: unknown } | undefined)?.rounds
  const isRound = (round: unknown) => Array.isArray(round) && round.every(isKept)
  return Array.isArray(rounds) && rounds.every(isRound) ? rounds : []
}

/**
 * Questions that go out before the run has come to them: what a run of this project asked last time,
 * and what this one will ask as soon as that can be told. Only the question is kept, never an answer.
 * An answer counts for a package only when the run comes to ask exactly the same about it, so a wrong
 * guess costs a request and changes nothing.
 */
export class AskedAhead {
  private readonly stopped = new AbortController()
  private readonly sent: Sent[] = []
  private readonly key: string

  /** `project` tells apart the runs that ask different questions. */
  constructor(project: string) {
    this.key = `asked:${project}`
  }

  /**
   * Sends what was asked last time, of the packages that the project still declares and that still
   * come from the registry they were asked at: no registry hears a name from an old cache entry.
   */
  recall(declared: AuditPackageInput[]): void {
    const names = new Set(declared.map(({ name }) => name))
    for (const round of questionsIn(readKept(this.key))) {
      const question = new Map(
        round.flatMap(([name, registry, versions]) =>
          names.has(name) && registryOf(name) === registry ? [[name, versions] as const] : []
        )
      )
      this.send(question)
    }
  }

  /** Sends a question, without the packages that the same was already sent about. */
  send(asked: Question): void {
    const question = new Map(
      [...asked].filter(([name, versions]) => !this.sentOf(name, versions).length)
    )
    if (question.size === 0) return
    debugLog.info('asked-ahead', `asking ahead about ${question.size} packages`)
    const failed = new Set<string>()
    const answers = fetchVulnerabilities(question, {
      signal: this.stopped.signal,
      // Said by nobody: what fails here is asked again, and said then.
      onFailure: ({ packages }) => {
        for (const name of packages) failed.add(name)
      },
    }).then((found) => ({ found, failed }))
    this.sent.push({ question, answers })
  }

  /**
   * The answer about a package, when exactly these versions of it were asked about and the
   * registry answered. Undefined otherwise.
   */
  async answer(
    name: string,
    versions: string[]
  ): Promise<{ found: PackageVulnerabilities | undefined } | undefined> {
    for (const { answers } of this.sentOf(name, versions)) {
      const { found, failed } = await answers
      if (!failed.has(name)) return { found: found.get(name) }
    }
    return undefined
  }

  /** What went out about exactly these versions of a package. */
  private sentOf(name: string, versions: string[]): Sent[] {
    return this.sent.filter(({ question }) => question.get(name)?.join(' ') === versions.join(' '))
  }

  /** Keeps what this run had to ask, for the next one. */
  remember(questions: Question[]): void {
    const rounds = questions.map((question) =>
      Array.from(question).flatMap(([name, versions]) => {
        const registry = registryOf(name)
        return registry ? [[name, registry, versions] satisfies Kept] : []
      })
    )
    writeKept(this.key, { rounds })
  }

  /** Hangs up on what nobody waited for, which would otherwise keep Node.js running. */
  stop(): void {
    this.stopped.abort()
  }
}

import { createHash } from 'node:crypto'
import { debugLog } from '../../shared/debug-logger'
import { readKept, writeKept } from '../../shared/http/etag-store'
import { registryTargetFor } from '../../shared/registry/registry-config'
import { auditVersionFor } from './audit-version'
import type { AuditPackageInput } from './per-version-audit'
import { type AdvisoryRequests, fetchVulnerabilities } from './vulnerability-checker'

/** The versions of each package that one request asks about, as it sends them. */
export type Question = ReadonlyMap<string, string[]>

/** What is kept of a question: each package with the registry it was put to, and the versions. */
type Kept = [name: string, registry: string, versions: string[]]

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/** Tells the registry of a package from others. Hashed, as its path may have a secret in it. */
function registryOf(name: string): string | undefined {
  const target = registryTargetFor(name)
  return target ? sha256(`${target.origin}${target.pathPrefix}`) : undefined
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
 * What comes of a request counts only when the run comes to make exactly the same one, and then its
 * failure does too: it is not made again. A wrong guess costs a request and changes nothing.
 */
export class AskedAhead {
  private readonly stopped = new AbortController()
  private readonly key: string
  /** What went out ahead. Whoever asks the same takes it from here. */
  readonly requests: AdvisoryRequests = new Map()

  /** `project` tells apart the runs that ask different questions. */
  constructor(project: string) {
    this.key = `asked:${project}`
  }

  /** Asking ahead is never needed: a run that fails at it asks when it comes to it. */
  optionally(ask: () => void): void {
    try {
      ask()
    } catch (error) {
      this.note(error)
    }
  }

  private note(error: unknown): void {
    debugLog.warn('asked-ahead', 'not asked ahead', error)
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

  send(question: Question): void {
    if (question.size === 0) return
    debugLog.info('asked-ahead', `asking ahead about ${question.size} packages`)
    // Failures are said by whoever comes to ask the same.
    fetchVulnerabilities(question, { signal: this.stopped.signal, requests: this.requests }).catch(
      (error: unknown) => this.note(error)
    )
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

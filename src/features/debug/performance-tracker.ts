import { comparePackageNames } from '../../shared/package-names'
import type {
  ControlTick,
  PackageTiming,
  PerformanceCounts,
  PerformancePhase,
  PerformanceSnapshot,
} from './types'

class PerformanceTracker {
  private startedAt: number | null = null
  private phases: Partial<Record<PerformancePhase, number>> = {}
  private counts: PerformanceCounts = {}
  private controlTicks: ControlTick[] = []
  private packageTimings: PackageTiming[] = []
  /** Where each name is in `packageTimings`. */
  private timedAt = new Map<string, number>()
  private failedPackages: string[] = []
  private packageManager: string | null = null

  start(): void {
    this.startedAt = Date.now()
    this.phases = {}
    this.counts = {}
    this.controlTicks = []
    this.packageTimings = []
    this.timedAt.clear()
    this.failedPackages = []
    this.packageManager = null
  }

  mark(phase: PerformancePhase): void {
    if (this.startedAt === null || this.phases[phase] !== undefined) return
    this.phases[phase] = Date.now() - this.startedAt
  }

  recordPhaseDuration(phase: PerformancePhase, durationMs: number): void {
    this.phases[phase] = durationMs
  }

  recordCounts(partial: Partial<PerformanceCounts>): void {
    this.counts = { ...this.counts, ...partial }
  }

  recordControlTick(tick: ControlTick): void {
    this.controlTicks.push(tick)
  }

  /** A package can take two requests: its time is that of both. */
  recordPackageTiming(timing: PackageTiming): void {
    const at = this.timedAt.get(timing.name)
    if (at === undefined) {
      this.timedAt.set(timing.name, this.packageTimings.length)
      this.packageTimings.push(timing)
      return
    }
    const latencyMs = this.packageTimings[at].latencyMs + timing.latencyMs
    this.packageTimings[at] = { ...timing, latencyMs }
  }

  recordFailedPackage(name: string): void {
    if (!this.failedPackages.includes(name)) {
      this.failedPackages.push(name)
    }
  }

  setPackageManager(name: string): void {
    this.packageManager = name
  }

  snapshot(): PerformanceSnapshot {
    const totalMs =
      this.startedAt === null ? null : (this.phases.allLoaded ?? Date.now() - this.startedAt)
    return {
      startedAt: this.startedAt,
      phases: { ...this.phases },
      totalMs,
      counts: { ...this.counts },
      controlTicks: [...this.controlTicks],
      packageTimings: [...this.packageTimings],
      // They failed in the order the registry answered.
      failedPackages: [...this.failedPackages].sort(comparePackageNames),
      packageManager: this.packageManager,
    }
  }

  reset(): void {
    this.startedAt = null
    this.phases = {}
    this.counts = {}
    this.controlTicks = []
    this.packageTimings = []
    this.timedAt.clear()
    this.failedPackages = []
    this.packageManager = null
  }
}

let instance: PerformanceTracker | null = null

export function getPerformanceTracker(): PerformanceTracker {
  if (!instance) instance = new PerformanceTracker()
  return instance
}

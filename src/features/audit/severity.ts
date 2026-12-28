import type { VulnerabilitySeverity } from '../../shared/types'

const SEVERITY_ORDER: Record<string, number> = {
  info: 0,
  low: 1,
  moderate: 2,
  high: 3,
  critical: 4,
}

export function isKnownSeverity(severity: string): severity is VulnerabilitySeverity {
  return Object.hasOwn(SEVERITY_ORDER, severity)
}

/** Sorts advisories the most severe first, and the older one of two that are equally severe. */
export function worstFirst(
  a: { severity: VulnerabilitySeverity; id: number },
  b: { severity: VulnerabilitySeverity; id: number }
): number {
  return SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] || a.id - b.id
}

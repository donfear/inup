import * as semver from 'semver'

/**
 * The version to audit for a declared spec: the lowest one its range allows. The bulk endpoint
 * takes concrete versions only — a raw compound range (`^1.2.0 || ^2.0.0`) silently matches
 * nothing. Specs that pin nothing (tags, aliases, git/file specs, `*`) are skipped.
 */
export function auditVersionFor(specifier: string): string | null {
  const range = semver.validRange(specifier)
  if (range === null || range === '*') return null
  return semver.minVersion(range)?.version ?? null
}

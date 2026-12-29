import * as semver from 'semver'

/** Most that is asked about is one version, which is its own lowest: nothing has to read it. */
const ONE_VERSION = /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})$/

/** A report asks about the same few specifiers for every declaration and every advisory. */
const workedOut = new Map<string, string | null>()

/**
 * The version to audit for a declared spec: the lowest one its range allows. The bulk endpoint
 * takes concrete versions only — a raw compound range (`^1.2.0 || ^2.0.0`) silently matches
 * nothing. Specs that pin nothing (tags, aliases, git/file specs, `*`) are skipped.
 */
export function auditVersionFor(specifier: string): string | null {
  if (ONE_VERSION.test(specifier)) return specifier
  let version = workedOut.get(specifier)
  if (version === undefined) {
    version = lowestOf(specifier)
    workedOut.set(specifier, version)
  }
  return version
}

function lowestOf(specifier: string): string | null {
  const range = semver.validRange(specifier)
  if (range === null || range === '*') return null
  return semver.minVersion(range)?.version ?? null
}

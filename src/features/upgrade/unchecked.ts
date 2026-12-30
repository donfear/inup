import { inWords } from '../../shared/list-names'
import { isCatalogReference, PNPM_WORKSPACE_FILE } from '../../shared/pnpm-catalogs'
import type { DependencyType } from '../../shared/types'

/*
 * What a run came upon and did not check. None of it is "up to date", so every report says it.
 */

/** A package.json, or the pnpm-workspace.yaml with the catalogs, that could not be read, and why. */
export interface UnreadableManifest {
  packageJsonPath: string
  reason: string
}

/** A folder the scan could not list, and why. */
export interface UnreadableFolder {
  path: string
  reason: string
}

/** A declaration of a registry package that was not checked, because of what it says. */
export interface SkippedDependency {
  name: string
  /** The specifier as written, in package.json or in the catalog. */
  current: string
  type: DependencyType
  packageJsonPath: string
  catalog?: string
  reason: string
}

/** What to call these files: mostly package.json files, but the catalogs have one of their own. */
export function unreadableFiles(unreadable: UnreadableManifest[]): string {
  const isCatalogFile = ({ packageJsonPath }: UnreadableManifest) =>
    packageJsonPath.endsWith(PNPM_WORKSPACE_FILE)
  return unreadable.some(isCatalogFile) ? 'file(s)' : 'package.json file(s)'
}

/**
 * Whether a person is told about a declaration that was left out. Not about a range under
 * peerDependencies: it says what a library works with, nothing that is out of date, and --apply
 * never writes it. A `catalog:` reference that leads nowhere is a mistake anywhere.
 */
export function isWorthSaying({ type, current }: SkippedDependency): boolean {
  return type !== 'peerDependencies' || isCatalogReference(current)
}

/** What a person is told about: each name with a specifier once, however often it is declared. */
export function worthSaying(skipped: SkippedDependency[]): SkippedDependency[] {
  const each = skipped
    .filter(isWorthSaying)
    .map((one) => [`${one.name} ${one.current}`, one] as const)
  return [...new Map(each).values()]
}

/** `1 dependency was`, `5 dependencies were` */
export function dependenciesWere(count: number): string {
  return `${count} ${count === 1 ? 'dependency was' : 'dependencies were'}`
}

/** The sentence for a run that found no update although it did not check everything, if it did not. */
export function uncheckedSummary({
  failed = 0,
  skipped = [],
  unreadable = [],
  unreadableFolders = [],
}: {
  /** Packages whose registry lookup failed. */
  failed?: number
  skipped?: SkippedDependency[]
  unreadable?: UnreadableManifest[]
  unreadableFolders?: UnreadableFolder[]
}): string | undefined {
  const said = worthSaying(skipped)
  const parts = [
    ...(failed > 0 ? [`${failed} package(s) could not be checked`] : []),
    ...(said.length > 0 ? [`${dependenciesWere(said.length)} not checked`] : []),
    ...(unreadable.length > 0
      ? [`${unreadable.length} ${unreadableFiles(unreadable)} could not be read`]
      : []),
    ...(unreadableFolders.length > 0
      ? [`${unreadableFolders.length} folder(s) could not be opened`]
      : []),
  ]
  return parts.length > 0 ? `No updates found, but ${inWords(parts)}` : undefined
}

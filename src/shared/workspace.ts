import { existsSync } from 'node:fs'
import { join, posix, relative, resolve, sep } from 'node:path'
import { findUp } from './fs/find-up'
import { readOptionalFile } from './fs/io'
import { loadYaml, PNPM_WORKSPACE_FILE } from './pnpm-catalogs'

export interface DeclaringWorkspace {
  root: string
  /** Whether pnpm-workspace.yaml lists the package, not `workspaces` in package.json. */
  pnpm: boolean
}

/**
 * The workspace that lists the package in `dir` as one of its members, or null when it stands on its
 * own. This decides whose `.npmrc` counts, so it is as strict as the package managers: a project
 * that only lies in the folder of a workspace is none of its members, and a member stays one when it
 * is a repository of its own. Unlike `findWorkspaceRoot`, it needs neither a lockfile nor the
 * package manager's name.
 *
 * Throws an `UnreadableFileError` when the file that would tell can't be read.
 */
export function findDeclaringWorkspace(dir: string): DeclaringWorkspace | null {
  const member = resolve(dir)
  const found = findUp<DeclaringWorkspace | null>(member, (root) => {
    const yamlFile = join(root, PNPM_WORKSPACE_FILE)
    const hasYaml = existsSync(yamlFile)
    if (root !== member) {
      const yaml = hasYaml && readOptionalFile<WorkspaceFile>(yamlFile, 'YAML', loadYaml().parse)
      if (yaml && lists(yaml.packages, root, member)) return { root, pnpm: true }
      const manifest = join(root, 'package.json')
      const workspaces = readOptionalFile<WorkspaceFile>(manifest, 'JSON', JSON.parse)?.workspaces
      if (lists(workspaces?.packages ?? workspaces, root, member)) return { root, pnpm: false }
    }
    // pnpm looks no further than the first pnpm-workspace.yaml.
    return hasYaml ? null : undefined
  })
  return found ?? null
}

interface WorkspaceFile {
  packages?: unknown
  workspaces?: { packages?: unknown }
}

/** Whether the globs in a workspace file include `member`. An exclusion wins wherever it stands. */
function lists(globs: unknown, root: string, member: string): boolean {
  if (!Array.isArray(globs)) return false
  // Compared as manifests, because `packages/**` includes `packages` itself.
  const manifest = [...relative(root, member).split(sep), 'package.json'].join('/')
  const matches = (glob: string) =>
    posix.matchesGlob(manifest, posix.join(glob.replace(/^\/+/, ''), 'package.json'))
  const patterns = globs.filter((glob) => typeof glob === 'string')
  return (
    patterns.some((glob) => !glob.startsWith('!') && matches(glob)) &&
    !patterns.some((glob) => glob.startsWith('!') && matches(glob.slice(1)))
  )
}

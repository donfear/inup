import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

export function findPackageJson(cwd: string = process.cwd()): string | null {
  const packageJsonPath = join(cwd, 'package.json')
  return existsSync(packageJsonPath) ? packageJsonPath : null
}

/** A folder as a program started there sees it: without links, in the case of the file system. */
export function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder)
  } catch {
    return folder
  }
}

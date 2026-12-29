import { existsSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * Whether the module at `url` is the program that was started. By the real paths: through a linked
 * folder, Node names the module by where it lies and `argv` by how it was reached.
 */
export function isMain(url: string): boolean {
  const started = process.argv[1]
  return existsSync(started) && realpathSync(started) === realpathSync(fileURLToPath(url))
}

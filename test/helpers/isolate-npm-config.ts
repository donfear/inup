import { join } from 'node:path'
import { vi } from 'vitest'

/**
 * Nothing of the machine that runs the test counts any more: not its npm config, and not the settings
 * that a package manager passes to the scripts it runs. Below `root`, `home/` is the user's folder,
 * and Node.js is installed in `node/`.
 *
 * Returns what puts `process.execPath` back; `vi.unstubAllEnvs` does the rest.
 */
export function isolateNpmConfig(root: string): () => void {
  for (const name of Object.keys(process.env)) {
    if (/^npm_config_/i.test(name)) vi.stubEnv(name, undefined)
  }
  vi.stubEnv('PREFIX', undefined)
  vi.stubEnv('HOME', join(root, 'home'))
  const { execPath } = process
  process.execPath = join(root, 'node', 'bin', 'node')
  return () => {
    process.execPath = execPath
  }
}

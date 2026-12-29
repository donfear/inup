import { join } from 'node:path'
import { vi } from 'vitest'

/**
 * The environment in which nothing of the machine that runs the test counts any more: not the config
 * of its package managers, and not the settings that these pass to the scripts they run. Below `root`,
 * `home/` is the user's folder, and Node.js is installed in `node/`: that one is `process.execPath`
 * and not in here.
 */
export function isolatedEnv(root: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    PREFIX: undefined,
    PATH: join(root, 'node', 'bin'),
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    LOCALAPPDATA: join(root, 'local'),
    XDG_CONFIG_HOME: undefined,
  }
  for (const name of Object.keys(process.env)) {
    if (/^(npm_config|pnpm_config|bun_config|yarn)_/i.test(name)) env[name] = undefined
  }
  return env
}

/**
 * `isolatedEnv` for the code under test in this process.
 *
 * Returns what puts `process.execPath` back; `vi.unstubAllEnvs` does the rest.
 */
export function isolateNpmConfig(root: string): () => void {
  for (const [name, value] of Object.entries(isolatedEnv(root))) vi.stubEnv(name, value)
  const { execPath } = process
  process.execPath = join(root, 'node', 'bin', 'node')
  return () => {
    process.execPath = execPath
  }
}

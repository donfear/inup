import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Gives the whole test run an empty home folder, before any worker starts. `os.homedir()` asks the
 * process, not the `process.env` of a worker thread, so `vi.stubEnv` can't change it. Without this,
 * tests read the npm and pnpm settings of whoever runs them, and a comparison that fails prints the
 * tokens in there. Settings in variables go for the same reason.
 */
export default function setup(): () => void {
  const home = mkdtempSync(join(tmpdir(), 'inup-test-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.XDG_CONFIG_HOME
  for (const name of Object.keys(process.env)) {
    if (/^(?:(?:npm|pnpm|bun)_config|yarn)_/i.test(name)) delete process.env[name]
  }
  return () => rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}

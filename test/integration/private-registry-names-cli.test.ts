import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bundleCli } from '../../scripts/build-cli.mjs'
import {
  answersOf,
  askedNames,
  expectedOutcome,
  outcome,
  ROWS,
  type Row,
  unsignedRegistries,
  writeRow,
} from '../fixtures/private-registry-rows'
import { isolatedEnv } from '../helpers/isolate-npm-config'
import { recordRegistries } from '../helpers/registry-recorder'

/**
 * The table of private-registry-names.test.ts with the built CLI, each run a process of its own:
 * with the environment that package managers pass on, its own working directory, and `--dir`.
 */

const PRELOAD = resolve('test/helpers/redirect-requests.cjs')
let outdir = ''
let cli = ''

beforeAll(async () => {
  outdir = mkdtempSync(join(tmpdir(), 'inup-private-cli-'))
  cli = await bundleCli({ outdir })
}, 60_000)

afterAll(() => {
  rmSync(outdir, { recursive: true, force: true })
})

function start(root: string, port: number, { dir = 'app', cwd = dir, env, packageManager }: Row) {
  const args = ['--require', PRELOAD, cli, '--json', '--no-native', '--dir', join(root, dir)]
  if (packageManager) args.push('--package-manager', packageManager)
  const child = spawn(process.execPath, args, {
    cwd: join(root, cwd),
    env: {
      // Without the variables that are not set: Windows doesn't tell NPM_CONFIG_X from npm_config_x,
      // and Node.js would take the first of the two.
      ...Object.fromEntries(
        Object.entries({ ...process.env, ...isolatedEnv(root) }).filter(([, value]) => value)
      ),
      // Caches and settings of inup itself. XDG_CONFIG_HOME would move files of Bun and pnpm, too.
      XDG_CACHE_HOME: root,
      APPDATA: root,
      NO_COLOR: '1',
      TEST_PORT: String(port),
      TEST_EXEC_PATH: join(root, 'node', 'bin', 'node'),
      ...Object.fromEntries(
        Object.entries(env ?? {}).map(([name, value]) => [name, value.replaceAll('<root>', root)])
      ),
    },
  })
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => {
      stdout += text
    })
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text
    })
    child.on('error', fail)
    child.on('close', (code) => done({ code, stdout, stderr }))
  })
}

for (const [group, rows] of Object.entries(ROWS)) {
  describe.concurrent(group, () => {
    it.each(rows)('$name', { timeout: 60_000 }, async (row) => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-private-')))
      const registries = await recordRegistries()
      try {
        writeRow(root, row)
        registries.answerWith(answersOf(row))
        const { code, stdout, stderr } = await start(root, registries.port, row)

        // Neither a crash, nor a connection to elsewhere, nor a warning of Node.js.
        expect(stderr).not.toMatch(/REFUSED|^\(node:|ExperimentalWarning/m)
        expect(code).toBe(0)
        expect(askedNames(registries.requests)).toEqual(row.asked)
        expect(outcome(root, stdout, stderr.split('\n'))).toEqual(expectedOutcome(row))
        if (row.secret) expect(stdout + stderr).not.toContain(row.secret)
        if (row.unsigned) expect(unsignedRegistries(registries.requests)).toEqual(row.unsigned)
      } finally {
        await registries.close()
        rmSync(root, { recursive: true, force: true })
      }
    })
  })
}

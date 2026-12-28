import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Hole } from '../helpers/advisory-endpoint'
import {
  type CliProject,
  createCliProject,
  type RegistryPackage,
  sectionOf as section,
} from '../helpers/cli-project'

/**
 * The built CLI from start to end: what a terminal, a script or an agent reads, and what is on the
 * disk afterwards. Each of these once went wrong only in the whole program, while its parts were
 * right.
 */

const PACKAGES: Record<string, RegistryPackage> = {
  zero: { '0.9.0': {}, '0.3.0': {}, '0.2.9': {}, '0.2.3': {} },
  'zero-only': { '0.9.0': {}, '0.2.3': {} },
  zod: { '2.0.0': {}, '1.5.0': {}, '1.4.0': {}, '1.0.0': {} },
  vite: { '1.5.0': {}, '1.0.0': {} },
}
const HOLES: Record<string, Hole[]> = {
  'zero-only': [{ ghsa: 'GHSA-zero', severity: 'high', ranges: { 1: '<0.9.0' } }],
  zod: [{ ghsa: 'GHSA-zod', severity: 'high', ranges: { 2: '<1.4.0' } }],
}

// Each run is a process of its own: give a busy machine room.
const SLOW = 60_000

describe('the built CLI', () => {
  let project: CliProject

  beforeAll(async () => {
    project = await createCliProject(PACKAGES, HOLES)
  }, SLOW)
  afterAll(() => project.close())

  const start = (dependencies: Record<string, string>, files: Record<string, unknown> = {}) =>
    project.reset({ 'package.json': { name: 'root', dependencies }, ...files })
  const declared = () => JSON.parse(project.read('package.json')).dependencies

  describe('with an exact version below 1.0.0', () => {
    const IGNORE_MAJOR = { 'inup.config.json': '{ "ignoreMajor": ["zero*"] }' }

    it(
      'offers a new 0.y as a breaking update, in every report',
      async () => {
        start({ zero: '0.2.3', 'zero-only': '0.2.3' })
        const { stdout } = await project.inup(['--agent'])
        expect(stdout).toContain('with a compatible update: 1, with a breaking one: 2')
        expect(section(stdout, 'Vulnerable: a compatible update fixes it')).toBeUndefined()
        expect(section(stdout, 'Vulnerable: only a breaking update fixes it')).toContain(
          '- zero-only 0.2.3 → 0.9.0: high, 1 advisory\n'
        )
        expect(stdout).toContain('- zero 0.2.3 → 0.2.9, breaking 0.9.0\n')

        const { outdated } = JSON.parse((await project.inup(['--json'])).stdout)
        expect(outdated).toEqual([
          expect.objectContaining({ name: 'zero', range: '0.2.9', hasMajorUpdate: true }),
          expect.objectContaining({ name: 'zero-only', range: '0.2.3', hasMajorUpdate: true }),
        ])
        expect((await project.inup(['--check'])).stdout).toMatch(/zero +0\.2\.3 → 0\.9\.0 .*major/)
      },
      SLOW
    )

    it(
      'writes it only when asked for the latest',
      async () => {
        start({ zero: '0.2.3', 'zero-only': '0.2.3' })
        await project.inup(['--apply', '--agent'])
        expect(declared()).toEqual({ zero: '0.2.9', 'zero-only': '0.2.3' })
        await project.inup(['--apply', '--target', 'latest'])
        expect(declared()).toEqual({ zero: '0.9.0', 'zero-only': '0.9.0' })
      },
      SLOW
    )

    it(
      'neither offers nor writes it with ignoreMajor',
      async () => {
        start({ zero: '0.2.3', 'zero-only': '0.2.3' }, IGNORE_MAJOR)
        const { stdout } = await project.inup(['--agent'])
        expect(stdout).toContain('with a compatible update: 1, with a breaking one: 0')
        expect(stdout).toContain(
          '- zero 0.2.3 → 0.2.9: 0.9.0 is held back by ignoreMajor in the config\n'
        )
        expect(section(stdout, 'Vulnerable: the fix is held back')).toContain('- zero-only 0.2.3: ')

        await project.inup(['--apply', '--target', 'latest'])
        expect(declared()).toEqual({ zero: '0.2.9', 'zero-only': '0.2.3' })
      },
      SLOW
    )
  })

  describe('when vulnerabilities were not checked', () => {
    it.each([
      ['--no-audit', ['--no-audit'], {}],
      ['a failed audit', [], { status: () => 503 }],
    ])(
      'gives no number of them: %s',
      async (_, flags, endpoint) => {
        start({ zod: '^1.0.0' })
        const { stdout } = await project.inup(['--agent', ...flags], endpoint)
        expect(stdout).toContain('with a compatible update: 1, with a breaking one: 1.\n')
        expect(stdout).toContain('Vulnerabilities were not checked.')
        expect(stdout).not.toMatch(/vulnerable: \d/)
        const { summary } = JSON.parse((await project.inup(['--json', ...flags], endpoint)).stdout)
        expect(summary.vulnerable).toBeNull()
      },
      SLOW
    )
  })

  describe('with --verify', () => {
    it(
      'tells an upgrade that can’t be installed from one the command fails with',
      async () => {
        // npm refuses the new zod, and the command the new vite.
        const files = { 'npm-refuses': '"zod": "^1.5.0"', 'no-new-vite.js': NO_NEW_VITE }
        const before = { vite: '^1.0.0', zod: '^1.0.0' }
        start(before, files)
        const command = ['--apply', '--verify', 'node no-new-vite.js']
        const { stdout } = await project.inup([...command, '--agent'])
        expect(stdout).toContain(
          'Nothing was written.\nPut back because the install fails with them: zod.\nPut back because `node no-new-vite.js` fails with them: vite.\n'
        )
        expect(section(stdout, 'Vulnerable: a compatible update fixes it')).toMatch(
          /^- zod \^1\.0\.0 → 1\.5\.0, breaking 2\.0\.0: high, .*put back: the install fails/
        )
        expect(stdout).toContain('- vite ^1.0.0 → 1.5.0: put back: `node no-new-vite.js` fails')
        expect(declared()).toEqual(before)

        start(before, files)
        const { outdated } = JSON.parse((await project.inup([...command, '--json'])).stdout)
        const [vite, zod] = outdated
        expect(vite.revertedByVerify).toBe('node no-new-vite.js')
        expect(vite).not.toHaveProperty('installFailed')
        expect(zod.installFailed).toBe(true)
        expect(declared()).toEqual(before)
      },
      SLOW
    )
  })

  describe('the installed version', () => {
    const copy = (name: string, version: string) => ({ name, version })

    it(
      'is never that of a folder the project happens to be in',
      async () => {
        start({}, { 'node_modules/zod/package.json': copy('zod', '1.4.0') })
        project.write('cloned/package.json', { dependencies: { zod: '^1.0.0' } })
        project.write('cloned/package-lock.json', '{}\n')
        project.write('cloned/.npmrc', `registry=${project.registry}/\n`)

        const cwd = 'cloned'
        const { stdout } = await project.inup(['--agent'], { cwd })
        expect(stdout).toContain('- zod ^1.0.0 → 1.5.0, breaking 2.0.0: high, 1 advisory\n')
        expect(stdout).not.toContain('installed 1.4.0')
        const { outdated } = JSON.parse((await project.inup(['--json'], { cwd })).stdout)
        expect(outdated[0]).not.toHaveProperty('installed')
      },
      SLOW
    )

    it(
      'is the one that each workspace package has',
      async () => {
        const member = (name: string) => ({ name, dependencies: { zod: '^1.0.0' } })
        project.reset({
          'package.json': { name: 'root', workspaces: ['packages/*'] },
          'packages/api/package.json': member('api'),
          'packages/web/package.json': member('web'),
          'node_modules/zod/package.json': copy('zod', '1.4.0'),
          'packages/web/node_modules/zod/package.json': copy('zod', '1.0.0'),
        })
        const { outdated } = JSON.parse((await project.inup(['--json'])).stdout)
        expect(outdated).toHaveLength(2)
        const installed = outdated.map((entry: Record<string, string>) => [
          entry.packageJsonPath.includes('web') ? 'web' : 'api',
          entry.installed,
        ])
        expect(Object.fromEntries(installed)).toEqual({ api: '1.4.0', web: '1.0.0' })
        const { stdout } = await project.inup(['zod', '--agent'])
        // One line for both: the vulnerable copy counts.
        expect(stdout).toContain('high, 1 advisory, the installed 1.0.0 is affected too\n')
        // The members are read at the same time, so either can be the first.
        expect(stdout).toMatch(
          /- installed (1\.4\.0, 1\.0\.0|1\.0\.0, 1\.4\.0), declared in packages/
        )
      },
      SLOW
    )
  })
})

const NO_NEW_VITE =
  "const { vite } = require('./package.json').dependencies\nprocess.exit(vite === '^1.0.0' ? 0 : 1)\n"

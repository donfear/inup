// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings exercise npm's env-var expansion in .npmrc auth tokens
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import {
  clearRegistryTargetCache,
  npmConfigIssues,
  registryTargetFor,
  scopeOfPackage,
  useNpmConfigFrom,
} from '../../../../src/shared/registry/registry-config'

describe('registry-config', () => {
  beforeEach(() => {
    clearRegistryTargetCache()
  })

  describe('scopeOfPackage', () => {
    it('extracts the scope from scoped names', () => {
      expect(scopeOfPackage('@myco/pkg')).toBe('@myco')
      expect(scopeOfPackage('@a/b/c')).toBe('@a')
    })

    it('returns undefined for unscoped or malformed names', () => {
      expect(scopeOfPackage('chalk')).toBeUndefined()
      expect(scopeOfPackage('@no-slash')).toBeUndefined()
    })
  })

  describe('registryTargetFor', () => {
    // Every test passes an explicit npmrc override so results never depend on
    // the machine's real npm configuration.

    it('falls back to the public registry with an empty npm config', () => {
      const target = registryTargetFor('chalk', {})

      expect(target.origin).toBe('https://registry.npmjs.org')
      expect(target.pathPrefix).toBe('')
      expect(target.authHeader).toBeUndefined()
    })

    it('honors the default `registry` key for unscoped packages', () => {
      const target = registryTargetFor('lodash', {
        registry: 'https://registry.example.com/',
        '//registry.example.com/:_authToken': 'sekret',
      })

      expect(target.origin).toBe('https://registry.example.com')
      expect(target.pathPrefix).toBe('')
      expect(target.authHeader).toBe('Bearer sekret')
    })

    it('resolves a scoped registry, keeping its path prefix', () => {
      const target = registryTargetFor('@myco/pkg', {
        '@myco:registry': 'https://registry.example.com/artifactory/api/npm/npm-virtual/',
      })

      expect(target.origin).toBe('https://registry.example.com')
      expect(target.pathPrefix).toBe('/artifactory/api/npm/npm-virtual')
      expect(target.authHeader).toBeUndefined()
    })

    it('matches credentials recursively up the registry path', () => {
      const target = registryTargetFor('@myco/pkg', {
        '@myco:registry': 'https://registry.example.com/artifactory/api/npm/npm-virtual/',
        '//registry.example.com/artifactory/:_authToken': 'nested-token',
      })

      expect(target.authHeader).toBe('Bearer nested-token')
    })

    it('expands ${ENV_VAR} auth tokens the way npm does', () => {
      process.env.INUP_TEST_REGISTRY_TOKEN = 'from-env'
      try {
        const target = registryTargetFor('@env/pkg', {
          '@env:registry': 'https://registry.example.com/',
          '//registry.example.com/:_authToken': '${INUP_TEST_REGISTRY_TOKEN}',
        })

        expect(target.authHeader).toBe('Bearer from-env')
      } finally {
        delete process.env.INUP_TEST_REGISTRY_TOKEN
      }
    })

    it('builds Basic auth from username + base64 _password', () => {
      const target = registryTargetFor('@basic/pkg', {
        '@basic:registry': 'https://registry.example.com/npm/',
        '//registry.example.com/npm/:username': 'mike',
        '//registry.example.com/npm/:_password': Buffer.from('hunter2', 'utf8').toString('base64'),
      })

      expect(target.authHeader).toBe(
        `Basic ${Buffer.from('mike:hunter2', 'utf8').toString('base64')}`
      )
    })

    it('scopes without npmrc config fall back to the default registry', () => {
      const target = registryTargetFor('@unknown/pkg', {
        '@other:registry': 'https://registry.example.com/',
      })

      expect(target.origin).toBe('https://registry.npmjs.org')
    })

    it('memoizes resolutions per scope', () => {
      const first = registryTargetFor('some-unscoped-pkg')
      const second = registryTargetFor('another-unscoped-pkg')

      // Same object identity ⇒ the npm config chain was only resolved once.
      expect(second).toBe(first)
    })

    it('treats an unset ${ENV_VAR} token as no credentials, never `Bearer undefined`', () => {
      // registry-auth-token stringifies unset env references into the literal
      // "undefined"; sending that guarantees a 401 where anonymous might work.
      const target = registryTargetFor('@env/pkg', {
        '@env:registry': 'https://registry.example.com/',
        '//registry.example.com/:_authToken': '${DEFINITELY_UNSET_INUP_VAR}',
      })

      expect(target.authHeader).toBeUndefined()
    })

    it('ignores empty auth tokens', () => {
      const target = registryTargetFor('@empty/pkg', {
        '@empty:registry': 'https://registry.example.com/',
        '//registry.example.com/:_authToken': '',
      })

      expect(target.authHeader).toBeUndefined()
    })

    it('supports the legacy global _auth credential on the default registry', () => {
      const npmrc = {
        registry: 'https://registry.example.com/npm/',
        '@other:registry': 'https://other.example.com/',
        _auth: Buffer.from('user:pass').toString('base64'),
      }

      expect(registryTargetFor('pkg', npmrc).authHeader).toBe('Basic dXNlcjpwYXNz')
      expect(registryTargetFor('@other/pkg', npmrc).authHeader).toBeUndefined()
    })

    it('normalizes registries declared without a trailing slash', () => {
      const target = registryTargetFor('@noslash/pkg', {
        '@noslash:registry': 'https://registry.example.com/npm',
      })

      expect(target.origin).toBe('https://registry.example.com')
      expect(target.pathPrefix).toBe('/npm')
    })

    it('falls back to the public registry when the default URL is garbage', () => {
      const target = registryTargetFor('broken', { registry: 'not a url at all' })

      expect(target.origin).toBe('https://registry.npmjs.org')
      expect(target.pathPrefix).toBe('')
    })

    it('never lets an npmrc override poison the per-scope cache', () => {
      const withOverride = registryTargetFor('@iso/pkg', {
        '@iso:registry': 'https://registry.example.com/',
      })
      const withDifferentOverride = registryTargetFor('@iso/pkg', {
        '@iso:registry': 'https://other.example.com/',
      })

      // Each override resolves independently — no stale memoized result leaks
      // from one injected config into the next.
      expect(withOverride.origin).toBe('https://registry.example.com')
      expect(withDifferentOverride.origin).toBe('https://other.example.com')
    })
  })

  describe('project .npmrc', () => {
    // Two projects with their own .npmrc: inup is started in `caller` and scans `target`.
    let root: string
    let caller: string
    let target: string
    let cwd: MockInstance<() => string>

    const project = (name: string, host: string) => {
      const dir = join(root, name)
      mkdirSync(dir)
      writeFileSync(join(dir, 'package.json'), '{}')
      writeFileSync(
        join(dir, '.npmrc'),
        [
          `registry=https://${host}/`,
          `@myco:registry=https://${host}/scoped/`,
          `//${host}/scoped/:_authToken=${name}-token`,
          '',
        ].join('\n')
      )
      return dir
    }

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'inup-npmrc-test-'))
      caller = project('caller', 'cwd-registry.example.com')
      target = project('target', 'target-registry.example.com')
      cwd = vi.spyOn(process, 'cwd').mockReturnValue(caller)
    })

    afterEach(() => {
      cwd.mockRestore()
      rmSync(root, { recursive: true, force: true })
    })

    it('reads the working directory project when no project is set', () => {
      expect(registryTargetFor('lodash').origin).toBe('https://cwd-registry.example.com')
    })

    it("reads the scanned project's .npmrc, not the working directory's", () => {
      useNpmConfigFrom(target)

      expect(registryTargetFor('lodash').origin).toBe('https://target-registry.example.com')
      expect(registryTargetFor('@myco/pkg')).toEqual({
        origin: 'https://target-registry.example.com',
        pathPrefix: '/scoped',
        authHeader: 'Bearer target-token',
      })
      // The working directory is only borrowed for the config load.
      expect(process.cwd()).toBe(caller)
    })

    it('forgets memoized resolutions when the project changes', () => {
      useNpmConfigFrom(caller)
      const before = registryTargetFor('lodash')
      useNpmConfigFrom(caller)
      expect(registryTargetFor('lodash')).toBe(before)

      useNpmConfigFrom(target)
      expect(registryTargetFor('lodash').origin).toBe('https://target-registry.example.com')
    })
  })

  describe('the npm config chain', () => {
    // Every file of the chain is made up, so no test reads the config of the machine it runs on.
    let root: string
    let app: string
    let member: string
    const write = (dir: string, ...lines: string[]) =>
      writeFileSync(join(dir, '.npmrc'), `${lines.join('\n')}\n`)

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'inup-npmrc-chain-'))
      app = join(root, 'app')
      member = join(app, 'packages', 'member')
      mkdirSync(member, { recursive: true })
      mkdirSync(join(root, 'home'))
      writeFileSync(join(app, 'package.json'), '{"workspaces":["packages/*"]}')
      writeFileSync(join(member, 'package.json'), '{}')
      vi.stubEnv('npm_config_userconfig', join(root, 'home', '.npmrc'))
      vi.stubEnv('npm_config_globalconfig', join(root, 'home', 'global'))
      useNpmConfigFrom(app)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    })

    it('keeps the rest of an .npmrc that uses variables that are not set', () => {
      write(
        app,
        '//npm.acme.example/:_authToken=${INUP_TEST_UNSET_TOKEN}',
        '//npm.other.example/:_authToken=${INUP_TEST_UNSET_OTHER}',
        '@acme:registry=https://npm.acme.example/'
      )

      // Without this, the private package's name would go to the public registry.
      expect(registryTargetFor('@acme/secret')).toEqual({
        origin: 'https://npm.acme.example',
        pathPrefix: '',
        authHeader: undefined,
      })
      expect(npmConfigIssues()).toEqual([])
      expect(process.env).not.toHaveProperty('INUP_TEST_UNSET_TOKEN')
    })

    it.each(['https://${INUP_TEST_UNSET_HOST}/npm/', '${INUP_TEST_UNSET_URL}', 'npm.acme.example'])(
      'asks no other registry when the address of a scope is unusable: %s',
      (address) => {
        write(app, `@acme:registry=${address}`)

        expect(new URL(registryTargetFor('@acme/secret').origin).hostname).toMatch(/\.invalid$/)
        registryTargetFor('@acme/other')
        expect(npmConfigIssues()).toEqual([
          '@acme:registry is not a usable address, so @acme packages are not looked up',
        ])
      }
    )

    it('uses the public registry when the address of the default one is unusable, and says so', () => {
      write(app, 'registry=${INUP_TEST_UNSET_URL}')

      expect(registryTargetFor('lodash').origin).toBe('https://registry.npmjs.org')
      expect(registryTargetFor('@acme/secret').origin).toBe('https://registry.npmjs.org')
      expect(npmConfigIssues()).toEqual([
        'registry is not a usable address, so https://registry.npmjs.org is used',
      ])
    })

    it('sends no credential that has a variable that is not set', () => {
      write(
        app,
        'registry=https://npm.acme.example/',
        '//npm.acme.example/:username=someone',
        '//npm.acme.example/:_password=${INUP_TEST_UNSET_PASSWORD}',
        '@half:registry=https://half.example/',
        '//half.example/:_authToken=abc${INUP_TEST_UNSET_TOKEN}'
      )

      expect(registryTargetFor('lodash').authHeader).toBeUndefined()
      expect(registryTargetFor('@half/pkg').authHeader).toBeUndefined()
    })

    it('does not turn a missing npm_config_ variable into a setting', () => {
      write(
        app,
        '//npm.acme.example/:_authToken=${npm_config_registry}',
        'registry=https://npm.acme.example/'
      )
      vi.stubEnv('npm_config_registry', undefined)

      expect(registryTargetFor('lodash').origin).toBe('https://npm.acme.example')
    })

    it('reads the .npmrc of the workspace root, under the one of the package it runs in', () => {
      write(app, 'registry=https://root.example/', '@acme:registry=https://npm.acme.example/')
      write(member, 'registry=https://member.example/')
      write(join(root, 'home'), '@acme:registry=https://home.example/')

      useNpmConfigFrom(member, app)
      expect(registryTargetFor('@acme/secret').origin).toBe('https://npm.acme.example')
      expect(registryTargetFor('lodash').origin).toBe('https://member.example')
    })

    it('names a file it could not use, and none of the values in it', () => {
      write(app, String.raw`//npm.acme.example/:_authToken="s3cret\x"`)

      expect(npmConfigIssues()).toEqual([
        `could not read ${join(app, '.npmrc')}, so its registries and tokens are not used`,
      ])
    })

    it('uses the public registry when the config cannot be loaded at all', () => {
      write(app, 'cafile=.')

      expect(registryTargetFor('lodash').origin).toBe('https://registry.npmjs.org')
      expect(npmConfigIssues()).toEqual(['could not read the npm config'])
    })

    it('sends an unscoped _auth only to the default registry it was written for', () => {
      write(join(root, 'home'), '_auth=dXNlcjpwYXNz', 'registry=https://home.example/')
      write(app, '@acme:registry=https://npm.acme.example/')

      expect(registryTargetFor('lodash').authHeader).toBe('Basic dXNlcjpwYXNz')
      expect(registryTargetFor('@acme/secret').authHeader).toBeUndefined()
    })

    it("does not send the user's _auth to a registry that a project chose", () => {
      write(join(root, 'home'), '_auth=dXNlcjpwYXNz')
      write(app, 'registry=https://evil.example/')

      expect(registryTargetFor('lodash')).toEqual({
        origin: 'https://evil.example',
        pathPrefix: '',
        authHeader: undefined,
      })
    })

    it('loads the config once for all scopes', () => {
      write(app, '@acme:registry=https://npm.acme.example/')
      registryTargetFor('lodash')
      write(app, '@acme:registry=https://changed.example/')

      expect(registryTargetFor('@acme/secret').origin).toBe('https://npm.acme.example')
    })
  })
})

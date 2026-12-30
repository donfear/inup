// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings exercise npm's env-var expansion in .npmrc auth tokens
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import {
  clearRegistryTargetCache,
  namesOnlyNpmRegistry,
  npmConfigIssues,
  registryRefusals,
  registryTargetFor,
  scopeOfPackage,
  useNpmConfigFrom,
} from '../../../../src/shared/registry/registry-config'
import { isolateNpmConfig } from '../../../helpers/isolate-npm-config'

describe('registry-config', () => {
  // Every file of the npm config is made up, so no test reads the one of the machine it runs on.
  let root: string
  let restoreNpmConfig: () => void

  beforeEach(() => {
    clearRegistryTargetCache()
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'inup-npmrc-test-')))
    restoreNpmConfig = isolateNpmConfig(root)
  })

  afterEach(() => {
    restoreNpmConfig()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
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

  describe('namesOnlyNpmRegistry', () => {
    const inProject = (...lines: string[]) => {
      const project = mkdtempSync(join(root, 'project-'))
      writeFileSync(join(project, '.npmrc'), lines.map((line) => `${line}\n`).join(''))
      useNpmConfigFrom(project)
      return namesOnlyNpmRegistry()
    }

    it('is so for a config that names no registry', () => {
      expect(inProject('//registry.npmjs.org/:_authToken=made-up')).toBe(true)
    })

    it('is so when npm’s own is the one that is named', () => {
      expect(
        inProject(
          'registry=https://registry.npmjs.org/',
          '@myco:registry=https://registry.npmjs.org'
        )
      ).toBe(true)
    })

    it.each([
      ['for every package', 'registry=https://registry.example.com/'],
      ['for a scope, whether or not it is used', '@myco:registry=https://registry.example.com/'],
      ['by a variable that is not set', 'registry=${INUP_TEST_UNSET}'],
    ])('is not so with another registry %s', (_, line) => {
      expect(inProject(line)).toBe(false)
    })

    it.each([
      [
        'a file that Yarn reads after its own',
        'yarn@4.1.0',
        '.npmrc',
        'registry=https://registry.example.com/\n',
      ],
      [
        'a file that only another version of Yarn reads',
        undefined,
        '.yarnrc',
        'registry "https://registry.example.com/"\n',
      ],
    ])('is not so with another registry in %s', (_, packageManager, file, line) => {
      const project = mkdtempSync(join(root, 'project-'))
      writeFileSync(join(project, 'package.json'), JSON.stringify({ packageManager }))
      writeFileSync(join(project, 'yarn.lock'), '')
      writeFileSync(join(project, file), line)
      useNpmConfigFrom(project)
      expect(namesOnlyNpmRegistry()).toBe(false)
    })
  })

  describe('registryTargetFor', () => {
    it('falls back to the public registry with an empty npm config', () => {
      const target = registryTargetFor('chalk', {})

      expect(target?.origin).toBe('https://registry.npmjs.org')
      expect(target?.pathPrefix).toBe('')
      expect(target?.authHeader).toBeUndefined()
    })

    it('honors the default `registry` key for unscoped packages', () => {
      const target = registryTargetFor('lodash', {
        registry: 'https://registry.example.com/',
        '//registry.example.com/:_authToken': 'sekret',
      })

      expect(target?.origin).toBe('https://registry.example.com')
      expect(target?.pathPrefix).toBe('')
      expect(target?.authHeader).toBe('Bearer sekret')
    })

    it('resolves a scoped registry, keeping its path prefix', () => {
      const target = registryTargetFor('@myco/pkg', {
        '@myco:registry': 'https://registry.example.com/artifactory/api/npm/npm-virtual/',
      })

      expect(target?.origin).toBe('https://registry.example.com')
      expect(target?.pathPrefix).toBe('/artifactory/api/npm/npm-virtual')
      expect(target?.authHeader).toBeUndefined()
    })

    it('matches credentials recursively up the registry path', () => {
      const target = registryTargetFor('@myco/pkg', {
        '@myco:registry': 'https://registry.example.com/artifactory/api/npm/npm-virtual/',
        '//registry.example.com/artifactory/:_authToken': 'nested-token',
      })

      expect(target?.authHeader).toBe('Bearer nested-token')
    })

    it('expands ${ENV_VAR} auth tokens the way npm does', () => {
      process.env.INUP_TEST_REGISTRY_TOKEN = 'from-env'
      try {
        const target = registryTargetFor('@env/pkg', {
          '@env:registry': 'https://registry.example.com/',
          '//registry.example.com/:_authToken': '${INUP_TEST_REGISTRY_TOKEN}',
        })

        expect(target?.authHeader).toBe('Bearer from-env')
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

      expect(target?.authHeader).toBe(
        `Basic ${Buffer.from('mike:hunter2', 'utf8').toString('base64')}`
      )
    })

    it('scopes without npmrc config fall back to the default registry', () => {
      const target = registryTargetFor('@unknown/pkg', {
        '@other:registry': 'https://registry.example.com/',
      })

      expect(target?.origin).toBe('https://registry.npmjs.org')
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

      expect(target?.authHeader).toBeUndefined()
    })

    it('ignores empty auth tokens', () => {
      const target = registryTargetFor('@empty/pkg', {
        '@empty:registry': 'https://registry.example.com/',
        '//registry.example.com/:_authToken': '',
      })

      expect(target?.authHeader).toBeUndefined()
    })

    it('supports the legacy global _auth credential on the default registry', () => {
      const npmrc = {
        registry: 'https://registry.example.com/npm/',
        '@other:registry': 'https://other.example.com/',
        _auth: Buffer.from('user:pass').toString('base64'),
      }

      expect(registryTargetFor('pkg', npmrc)?.authHeader).toBe('Basic dXNlcjpwYXNz')
      expect(registryTargetFor('@other/pkg', npmrc)?.authHeader).toBeUndefined()
    })

    it('normalizes registries declared without a trailing slash', () => {
      const target = registryTargetFor('@noslash/pkg', {
        '@noslash:registry': 'https://registry.example.com/npm',
      })

      expect(target?.origin).toBe('https://registry.example.com')
      expect(target?.pathPrefix).toBe('/npm')
    })

    it.each(['not a url at all', 'localhost:4873', 'file:///registry', '', '${INUP_TEST_UNSET}'])(
      'has no target when the address of the default registry is unusable: "%s"',
      (registry) => {
        expect(registryTargetFor('broken', { registry })).toBeNull()
        expect(registryTargetFor('@acme/secret', { registry })).toBeNull()
      }
    )

    it('never lets an npmrc override poison the per-scope cache', () => {
      const withOverride = registryTargetFor('@iso/pkg', {
        '@iso:registry': 'https://registry.example.com/',
      })
      const withDifferentOverride = registryTargetFor('@iso/pkg', {
        '@iso:registry': 'https://other.example.com/',
      })

      // Each override resolves independently — no stale memoized result leaks
      // from one injected config into the next.
      expect(withOverride?.origin).toBe('https://registry.example.com')
      expect(withDifferentOverride?.origin).toBe('https://other.example.com')
    })
  })

  describe('registryRefusals', () => {
    it('groups the names that are not looked up under the warning that says why', () => {
      const project = join(root, 'refusing')
      mkdirSync(project)
      writeFileSync(join(project, 'package.json'), '{}')
      writeFileSync(join(project, '.npmrc'), '@a:registry=nowhere\n@b:registry=\n')
      useNpmConfigFrom(project)
      const names = ['@a/one', 'plain', '@b/two', '@a/three']
      for (const name of names) registryTargetFor(name)

      const file = join(project, '.npmrc')
      expect(registryRefusals(names)).toEqual([
        {
          configIssue: `@a:registry in ${file} is not a web address, so @a packages are not looked up`,
          packages: ['@a/one', '@a/three'],
        },
        {
          configIssue: `@b:registry in ${file} is empty, so @b packages are not looked up`,
          packages: ['@b/two'],
        },
      ])
      expect(npmConfigIssues()).toEqual(registryRefusals(names).map((one) => one.configIssue))
    })
  })

  describe('what a variable of a config file gives', () => {
    const SECRET = 'made-up-SECRET'
    let app: string
    let file: string

    beforeEach(() => {
      vi.stubEnv('INUP_TEST_SECRET', SECRET)
      app = join(root, 'told')
      mkdirSync(app)
      writeFileSync(join(app, 'package.json'), '{}')
      file = join(app, '.npmrc')
    })

    /** The warnings for a project whose .npmrc has these lines. */
    const issuesFor = (names: string[], ...lines: string[]) => {
      writeFileSync(file, `${lines.join('\n')}\n`)
      useNpmConfigFrom(app, 'npm')
      for (const name of names) registryTargetFor(name)
      return npmConfigIssues()
    }
    /** Its path in slashes: a backslash before `${` keeps the variable from being filled in. */
    const inApp = (name: string) => `${app.replaceAll('\\', '/')}/${name}`
    const emptyIn = (name: string) =>
      `registry in ${name} is empty, so packages without a registry of their own scope are not looked up`

    it.each(['userconfig', 'globalconfig'])('names the file of %s as it is written', (key) => {
      writeFileSync(join(app, `${SECRET}.rc`), 'registry=\n@${INUP_TEST_UNSET}:registry=x\n')
      const written = `${key}=./\${INUP_TEST_SECRET}.rc`
      const named = `the file named by ${written} in ${file}`

      expect(issuesFor(['plain', '@a/b'], written)).toEqual([
        `a scope in ${named} uses \${INUP_TEST_UNSET}, which is not set, so scoped packages without a registry of their own are not looked up`,
        emptyIn(named),
      ])
    })

    it('names the global npmrc below a prefix as that is written', () => {
      // npm takes no prefix from a project.
      const users = join(root, 'home', '.npmrc')
      mkdirSync(join(root, 'home'))
      writeFileSync(users, 'prefix=./${INUP_TEST_SECRET}\n')
      mkdirSync(join(app, SECRET, 'etc'), { recursive: true })
      writeFileSync(join(app, SECRET, 'etc', 'npmrc'), 'registry=\n')

      expect(issuesFor(['plain'])).toEqual([
        emptyIn(`the etc/npmrc of prefix=./\${INUP_TEST_SECRET} in ${users}`),
      ])
    })

    it.each(['userconfig', 'npm_globalconfig', 'prefix'])(
      'does the same for %s in a variable',
      (name) => {
        vi.stubEnv(`npm_config_${name}`, inApp('${INUP_TEST_SECRET}'))
        const folder = name === 'prefix' ? join(app, SECRET, 'etc') : app
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, name === 'prefix' ? 'npmrc' : SECRET), 'registry=\n')

        const issues = issuesFor(['plain'])
        expect(issues).toHaveLength(1)
        expect(issues[0]).toContain(`=${inApp('${INUP_TEST_SECRET}')} in the environment`)
        expect(issues[0]).not.toContain(SECRET)
      }
    )

    it('names the file of npmrcAuthFile in pnpm as it is written', () => {
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'))
      mkdirSync(join(root, 'xdg', 'pnpm'), { recursive: true })
      const yaml = join(root, 'xdg', 'pnpm', 'config.yaml')
      writeFileSync(yaml, 'npmrcAuthFile: ./${INUP_TEST_SECRET}.rc\n')
      writeFileSync(join(app, 'package.json'), '{"packageManager":"pnpm@11.28.0"}')
      writeFileSync(join(app, `${SECRET}.rc`), 'registry=\n')
      useNpmConfigFrom(app)
      registryTargetFor('plain')

      expect(npmConfigIssues()).toEqual([
        emptyIn(`the file named by npmrcAuthFile=./\${INUP_TEST_SECRET}.rc in ${yaml}`),
      ])
    })

    /** `userconfig` of the project, in a variable, and the file it names with these lines. */
    const namedByVariable = (...lines: string[]) => {
      writeFileSync(join(app, `${SECRET}.rc`), `${lines.join('\n')}\n`)
      const setting = 'userconfig=./${INUP_TEST_SECRET}.rc'
      return { setting, named: `the file named by ${setting} in ${file}` }
    }

    it.each(['globalconfig', 'prefix'])(
      'names a file that a variable names by the same words when %s stands in it',
      (key) => {
        const value = './${INUP_TEST_SECRET}.global'
        // npm takes no prefix from a project, so the project names the file of the user.
        const { setting, named } = namedByVariable(`${key}=${value}`)
        const global = join(app, `${SECRET}.global`)
        if (key === 'prefix') mkdirSync(join(global, 'etc'), { recursive: true })
        writeFileSync(key === 'prefix' ? join(global, 'etc', 'npmrc') : global, 'registry=\n')
        const what = key === 'prefix' ? 'the etc/npmrc of' : 'the file named by'

        expect(issuesFor(['plain'], setting)).toEqual([
          emptyIn(`${what} ${key}=${value} in ${named}`),
        ])
      }
    )

    it('names it the same way for the address that a variable gives in there', () => {
      const { setting, named } = namedByVariable('registry=https://${INUP_TEST_SECRET}.example/')
      issuesFor([], setting)

      expect(registryTargetFor('plain')?.shown).toBe(
        `the registry that registry in ${named} takes from a variable`
      )
    })

    it('names it the same way where the versions of a package manager disagree', () => {
      vi.stubEnv('npm_config_userconfig', inApp('${INUP_TEST_SECRET}.rc'))
      writeFileSync(join(app, `${SECRET}.rc`), 'registry=https://user.example/\n')
      const yarnrc = join(app, '.yarnrc.yml')
      writeFileSync(yarnrc, 'npmRegistryServer: "https://yarnrc.example"\n')
      useNpmConfigFrom(app, 'yarn')
      registryTargetFor('plain')

      const userconfig = inApp('${INUP_TEST_SECRET}.rc')
      expect(npmConfigIssues()).toEqual([
        `which of ${yarnrc} and the file named by userconfig=${userconfig} in the environment names the registry depends on the version of yarn, so packages without a registry of their own scope are not looked up. "packageManager" in package.json can say which version it is`,
      ])
    })

    it('names a file by its path where no variable gave it', () => {
      writeFileSync(join(app, 'ci.npmrc'), 'registry=\n')

      expect(issuesFor(['plain'], 'userconfig=./ci.npmrc')).toEqual([
        emptyIn(join(app, 'ci.npmrc')),
      ])
    })

    it('does the same for npmrcAuthFile in pnpm', () => {
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'))
      mkdirSync(join(root, 'xdg', 'pnpm'), { recursive: true })
      writeFileSync(join(root, 'xdg', 'pnpm', 'config.yaml'), 'npmrcAuthFile: ./ci.npmrc\n')
      writeFileSync(join(app, 'package.json'), '{"packageManager":"pnpm@11.28.0"}')
      writeFileSync(join(app, 'ci.npmrc'), 'registry=\n')
      useNpmConfigFrom(app)
      registryTargetFor('plain')

      expect(npmConfigIssues()).toEqual([emptyIn(join(app, 'ci.npmrc'))])
    })

    // The part with the escape and the line break leads nowhere, so this is a path on every system.
    const FORGING = `${String.raw`./\u001b[31m\n/../`}\${INUP_TEST_SECRET}.rc`
    const CLEANED = './ /../${INUP_TEST_SECRET}.rc'

    it('writes a path from an .npmrc on one line, without escapes', () => {
      writeFileSync(join(app, `${SECRET}.rc`), 'registry=\n')

      expect(issuesFor(['plain'], `userconfig="${FORGING}"`)).toEqual([
        emptyIn(`the file named by userconfig=${CLEANED} in ${file}`),
      ])
    })

    it('writes npmrcAuthFile of pnpm on one line, without escapes', () => {
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'))
      mkdirSync(join(root, 'xdg', 'pnpm'), { recursive: true })
      const yaml = join(root, 'xdg', 'pnpm', 'config.yaml')
      writeFileSync(yaml, `npmrcAuthFile: "${FORGING}"\n`)
      writeFileSync(join(app, 'package.json'), '{"packageManager":"pnpm@11.28.0"}')
      writeFileSync(join(app, `${SECRET}.rc`), 'registry=\n')
      useNpmConfigFrom(app)
      registryTargetFor('plain')

      expect(npmConfigIssues()).toEqual([
        emptyIn(`the file named by npmrcAuthFile=${CLEANED} in ${yaml}`),
      ])
    })

    it.each([
      ['the host', 'https://${INUP_TEST_SECRET}.example/'],
      ['the port', 'https://registry.example:${INUP_TEST_PORT}/'],
      ['all of it', '${INUP_TEST_URL}'],
      ['a password that ends the host', 'https://user:${INUP_TEST_SLASH}@registry.example/'],
    ])('does not print an address where a variable gives %s', (_, address) => {
      vi.stubEnv('INUP_TEST_PORT', '4873')
      vi.stubEnv('INUP_TEST_URL', 'https://registry.example/')
      vi.stubEnv('INUP_TEST_SLASH', '4873/up')
      issuesFor([], `registry=${address}`)

      expect(registryTargetFor('plain')?.shown).toBe(
        `the registry that registry in ${file} takes from a variable`
      )
    })

    it.each([
      'https://registry.example/',
      'https://registry.example/${INUP_TEST_SECRET}/',
      'https://user:${INUP_TEST_SECRET}@registry.example/',
    ])('prints the host that stands in %s', (address) => {
      issuesFor([], `registry=${address}`)

      expect(registryTargetFor('plain')).not.toHaveProperty('shown')
    })

    it.each([
      ['yarn', '.yarnrc.yml', 'npmRegistryServer: "https://${INUP_TEST_SECRET}.example"\n'],
      ['pnpm', 'xdg/pnpm/config.yaml', 'registry: https://${INUP_TEST_SECRET}.example\n'],
      ['bun', 'bunfig.toml', '[install]\nregistry = "$INUP_TEST_URL"\n'],
    ] as const)('knows the same of an address that %s fills in', (manager, path, content) => {
      vi.stubEnv('INUP_TEST_URL', 'https://registry.example/')
      vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'))
      mkdirSync(join(root, 'xdg', 'pnpm'), { recursive: true })
      const at = path.startsWith('xdg') ? join(root, path) : join(app, path)
      writeFileSync(at, content)
      writeFileSync(
        join(app, 'package.json'),
        `{"packageManager":"${{ yarn: 'yarn@4.0.0', pnpm: 'pnpm@11.28.0', bun: 'bun@1.4.4' }[manager]}"}`
      )
      useNpmConfigFrom(app)

      expect(registryTargetFor('plain')?.shown).toBe(
        `the registry that registry in ${at} takes from a variable`
      )
    })
  })

  describe('project .npmrc', () => {
    // Two projects with their own .npmrc: inup is started in `caller` and scans `target`.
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
      caller = project('caller', 'cwd-registry.example.com')
      target = project('target', 'target-registry.example.com')
      cwd = vi.spyOn(process, 'cwd').mockReturnValue(caller)
    })

    afterEach(() => {
      cwd.mockRestore()
    })

    it('reads the working directory project when no project is set', () => {
      expect(registryTargetFor('lodash')?.origin).toBe('https://cwd-registry.example.com')
    })

    it("reads the scanned project's .npmrc, not the working directory's", () => {
      useNpmConfigFrom(target)

      expect(registryTargetFor('lodash')?.origin).toBe('https://target-registry.example.com')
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
      expect(registryTargetFor('lodash')?.origin).toBe('https://target-registry.example.com')
    })
  })

  describe('the npm config chain', () => {
    let app: string
    let member: string
    const write = (dir: string, ...lines: string[]) => {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.npmrc'), `${lines.join('\n')}\n`)
    }
    const originOf = (name: string) => registryTargetFor(name)?.origin

    beforeEach(() => {
      app = join(root, 'app')
      member = join(app, 'packages', 'member')
      mkdirSync(member, { recursive: true })
      writeFileSync(join(app, 'package.json'), '{"workspaces":["packages/*"]}')
      writeFileSync(join(member, 'package.json'), '{}')
      useNpmConfigFrom(app)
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
    })

    it.each([
      ['https://${INUP_TEST_UNSET}/npm/', 'uses ${INUP_TEST_UNSET}, which is not set'],
      ['${INUP_TEST_UNSET}', 'uses ${INUP_TEST_UNSET}, which is not set'],
      ['npm.acme.example', 'is not a web address'],
      ['', 'is empty'],
    ])('has no registry for a scope whose address is unusable: "%s"', (address, reason) => {
      write(app, `@acme:registry=${address}`)

      expect(registryTargetFor('@acme/secret')).toBeNull()
      expect(registryTargetFor('@acme/other')).toBeNull()
      expect(npmConfigIssues()).toEqual([
        `@acme:registry in ${join(app, '.npmrc')} ${reason}, so @acme packages are not looked up`,
      ])
    })

    it('has no registry when the address of the default one is unusable, and says so once', () => {
      write(app, 'registry=${INUP_TEST_UNSET}')
      write(join(root, 'home'), 'registry=https://home.example/')

      expect(registryTargetFor('lodash')).toBeNull()
      expect(registryTargetFor('@acme/secret')).toBeNull()
      expect(npmConfigIssues()).toEqual([
        `registry in ${join(app, '.npmrc')} uses \${INUP_TEST_UNSET}, which is not set, so packages without a registry of their own scope are not looked up`,
      ])
    })

    it('has the issues in the same order, whichever scope was needed first', () => {
      write(app, '@zeta:registry=nowhere', '@acme:registry=nowhere')
      const said = (...names: string[]) => {
        clearRegistryTargetCache()
        useNpmConfigFrom(app)
        for (const name of names) registryTargetFor(name)
        return npmConfigIssues()
      }

      const issues = said('@zeta/a', '@acme/a')

      expect(issues.map((issue) => issue.split(':')[0])).toEqual(['@acme', '@zeta'])
      expect(said('@acme/a', '@zeta/a')).toEqual(issues)
    })

    it('never repeats an address in a message, because it may hold a password', () => {
      write(app, 'registry=htp//someone:s3cret@npm.acme.example')

      expect(registryTargetFor('lodash')).toBeNull()
      expect(npmConfigIssues().join()).not.toContain('s3cret')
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
      write(join(root, 'home'), '//half.example/:_authToken=weaker')

      expect(registryTargetFor('lodash')?.authHeader).toBeUndefined()
      expect(registryTargetFor('@half/pkg')?.authHeader).toBeUndefined()
    })

    it('does not turn a missing npm_config_ variable into a setting', () => {
      write(
        app,
        '//npm.acme.example/:_authToken=${npm_config_registry}',
        'registry=https://npm.acme.example/'
      )

      expect(originOf('lodash')).toBe('https://npm.acme.example')
    })

    it('reads the .npmrc of the workspace root instead of the one of a member', () => {
      write(app, 'registry=https://root.example/', '@acme:registry=https://npm.acme.example/')
      write(member, 'registry=https://member.example/')
      write(join(root, 'home'), '@acme:registry=https://home.example/')

      useNpmConfigFrom(member)
      expect(originOf('@acme/secret')).toBe('https://npm.acme.example')
      expect(originOf('lodash')).toBe('https://root.example')
      expect(npmConfigIssues()).toEqual([
        `${join(member, '.npmrc')} is ignored: in a workspace, only the .npmrc of the root counts`,
      ])
    })

    it('says nothing about an .npmrc of a member that has no registry and no token', () => {
      write(member, 'save-exact=true')

      useNpmConfigFrom(member)
      expect(npmConfigIssues()).toEqual([])
    })

    it('goes by the package manager the user chose', () => {
      write(app, 'registry=https://root.example/')
      write(member, 'registry=https://member.example/')

      useNpmConfigFrom(member, 'npm')
      expect(originOf('lodash')).toBe('https://root.example')
      // Yarn 1 would ask the one, and Yarn 2 and newer versions the other.
      useNpmConfigFrom(member, 'yarn')
      expect(registryTargetFor('lodash')).toBeNull()
    })

    it('asks when both orders of an unknown version lead to the same registry', () => {
      writeFileSync(join(app, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]')
      write(app, 'registry=https://root.example')
      write(member, 'registry=https://root.example/', '//root.example/:_authToken=made-up')

      useNpmConfigFrom(member, 'pnpm')
      expect(registryTargetFor('lodash')).toEqual({
        origin: 'https://root.example',
        pathPrefix: '',
        authHeader: 'Bearer made-up',
      })
    })

    it('has no registry when only one order of an unknown version gives a usable one', () => {
      writeFileSync(join(app, 'pnpm-workspace.yaml'), 'packages: ["packages/*"]')
      write(app, 'registry=https://root.example')
      write(member, '@acme:registry=')

      useNpmConfigFrom(member, 'pnpm')
      expect(originOf('lodash')).toBe('https://root.example')
      expect(registryTargetFor('@acme/secret')).toBeNull()
      expect(npmConfigIssues()).toEqual([
        `@acme:registry in ${join(member, '.npmrc')} is empty, so @acme packages are not looked up`,
      ])
    })

    it('reads the .npmrc of all folders above in Yarn 1', () => {
      write(root, '@acme:registry=https://above.example/')
      writeFileSync(join(app, 'yarn.lock'), '# yarn lockfile v1\n')

      expect(originOf('@acme/secret')).toBe('https://above.example')
      useNpmConfigFrom(app, 'npm')
      expect(originOf('@acme/secret')).toBe('https://registry.npmjs.org')
    })

    it('keeps an .npmrc with a value it does not understand', () => {
      write(
        app,
        'cafile=.',
        '//npm.acme.example/:tokenHelper=${HOME}/helper',
        String.raw`//npm.acme.example/:_authToken="s3cret\x"`,
        '@acme:registry=https://npm.acme.example/'
      )

      expect(originOf('@acme/secret')).toBe('https://npm.acme.example')
      expect(npmConfigIssues()).toEqual([])
    })

    it('asks nobody when a file that comes first cannot be read, and names it', () => {
      writeFileSync(
        join(app, '.npmrc'),
        Buffer.from('@acme:registry=https://x.example/', 'utf16le')
      )
      write(join(root, 'home'), 'registry=https://home.example/')
      const issue = `could not read ${join(app, '.npmrc')} (it is not UTF-8 text), so packages whose registry it may name are not looked up`

      expect(npmConfigIssues()).toEqual([issue])
      expect(registryTargetFor('lodash')).toBeNull()
      expect(npmConfigIssues()).toEqual([issue])
    })

    it('still asks a registry that is named before the file that cannot be read', () => {
      write(app, '@acme:registry=https://npm.acme.example/')
      mkdirSync(join(root, 'home'))
      writeFileSync(join(root, 'home', '.npmrc'), Buffer.from('registry=x', 'utf16le'))

      expect(originOf('@acme/secret')).toBe('https://npm.acme.example')
      expect(registryTargetFor('lodash')).toBeNull()
    })

    it('finds the file of the user and the global one where npm is told they are', () => {
      write(app, 'userconfig=./ci.npmrc')
      writeFileSync(join(app, 'ci.npmrc'), 'prefix=~/global\nregistry=https://user.example/\n')
      mkdirSync(join(root, 'home', 'global', 'etc'), { recursive: true })
      const global = join(root, 'home', 'global', 'etc', 'npmrc')
      writeFileSync(global, '@acme:registry=https://global.example/\n')

      expect(originOf('lodash')).toBe('https://user.example')
      expect(originOf('@acme/secret')).toBe('https://global.example')

      // For the others a project must not choose the file of the user.
      useNpmConfigFrom(app, 'pnpm')
      expect(originOf('lodash')).toBe('https://registry.npmjs.org')
    })

    it('finds the file of the user without HOME', () => {
      vi.stubEnv('HOME', undefined)
      vi.stubEnv('npm_config_userconfig', join(root, 'user.npmrc'))
      writeFileSync(join(root, 'user.npmrc'), 'registry=https://user.example/\n')

      expect(originOf('lodash')).toBe('https://user.example')
    })

    it('takes the npmrc of the npm beside Node.js when there is none in the PATH', () => {
      vi.stubEnv('PATH', undefined)
      const lib = process.platform === 'win32' ? 'bin' : 'lib'
      const npm = join(root, 'node', lib, 'node_modules', 'npm')
      mkdirSync(npm, { recursive: true })
      writeFileSync(join(npm, 'npmrc'), 'registry=https://builtin.example/\n')

      expect(originOf('lodash')).toBe('https://builtin.example')
    })

    it('reads the config of a folder that is not there as that of any other', () => {
      write(join(root, 'home'), 'registry=https://home.example/')

      useNpmConfigFrom(join(root, 'nowhere'))
      expect(originOf('lodash')).toBe('https://home.example')
    })

    it('keeps the underscores in the name of a scope', () => {
      vi.stubEnv('npm_config_@my_scope:registry', 'https://env.example/')

      expect(originOf('@my_scope/pkg')).toBe('https://env.example')
    })

    it('takes the folder in PREFIX for the global npmrc', () => {
      vi.stubEnv('PREFIX', join(root, 'prefix'))
      mkdirSync(join(root, 'prefix', 'etc'), { recursive: true })
      const global = join(root, 'prefix', 'etc', 'npmrc')
      writeFileSync(global, 'registry=https://global.example/\n')

      expect(originOf('lodash')).toBe('https://global.example')
    })

    it('finds the npmrc files beside node.exe on Windows', () => {
      const { platform } = process
      Object.defineProperty(process, 'platform', { value: 'win32' })
      try {
        const npm = join(root, 'node', 'bin', 'node_modules', 'npm')
        mkdirSync(npm, { recursive: true })
        writeFileSync(join(npm, 'npmrc'), '@acme:registry=https://builtin.example/\n')
        mkdirSync(join(root, 'node', 'bin', 'etc'))
        writeFileSync(join(root, 'node', 'bin', 'etc', 'npmrc'), 'registry=https://global.example/')

        expect(originOf('@acme/secret')).toBe('https://builtin.example')
        expect(originOf('lodash')).toBe('https://global.example')

        // Another npm comes first in a terminal.
        const other = join(root, 'other')
        mkdirSync(join(other, 'node_modules', 'npm'), { recursive: true })
        writeFileSync(join(other, 'npm.cmd'), '')
        vi.stubEnv('PATH', other)
        useNpmConfigFrom(root)
        expect(originOf('@acme/secret')).toBe('https://builtin.example')
        writeFileSync(
          join(other, 'node_modules', 'npm', 'npmrc'),
          '@acme:registry=https://other.example/\n'
        )
        useNpmConfigFrom(app)
        expect(originOf('@acme/secret')).toBe('https://other.example')
      } finally {
        Object.defineProperty(process, 'platform', { value: platform })
      }
    })

    it('reads npm_config_ variables as npm does', () => {
      write(app, 'registry=https://app.example/', '@acme:registry=https://app.example/')
      vi.stubEnv('NPM_CONFIG_REGISTRY', 'https://env.example/')
      vi.stubEnv('npm_config_@acme:registry', 'https://acme.example/')
      vi.stubEnv('npm_config_//acme.example/:_authToken', 'made-up')
      vi.stubEnv('npm_config__auth', 'dXNlcjpwYXNz')
      vi.stubEnv('npm_config_userconfig', '')

      expect(registryTargetFor('lodash')).toEqual({
        origin: 'https://env.example',
        pathPrefix: '',
        authHeader: 'Basic dXNlcjpwYXNz',
      })
      expect(registryTargetFor('@acme/secret')).toMatchObject({
        origin: 'https://acme.example',
        authHeader: 'Bearer made-up',
      })
    })

    it.each([
      ['${INUP_TEST_HOST}', 'https://set.example'],
      ['${INUP_TEST_UNSET:-default.example}', 'https://default.example'],
      ['${INUP_TEST_UNSET-default.example}', 'https://default.example'],
      ['${INUP_TEST_EMPTY:-default.example}', 'https://default.example'],
      ['${INUP_TEST_HOST:-default.example}', 'https://set.example'],
      ['a${INUP_TEST_UNSET?}.example', 'https://a.example'],
    ])('fills in %s', (host, origin) => {
      vi.stubEnv('INUP_TEST_HOST', 'set.example')
      vi.stubEnv('INUP_TEST_EMPTY', '')
      write(app, `registry=https://${host}/`)

      expect(originOf('lodash')).toBe(origin)
    })

    it('fills in the name of a scope, and leaves an escaped variable alone', () => {
      vi.stubEnv('INUP_TEST_SCOPE', 'acme')
      write(
        app,
        '@${INUP_TEST_SCOPE}:registry=https://npm.acme.example/',
        '//npm.acme.example/:_authToken=a\\${INUP_TEST_SCOPE}'
      )

      expect(registryTargetFor('@acme/secret')).toMatchObject({
        origin: 'https://npm.acme.example',
        authHeader: 'Bearer a${INUP_TEST_SCOPE}',
      })
    })

    it('asks nobody about a scope when one in the file has a variable that is not set', () => {
      write(
        app,
        '@${INUP_TEST_UNSET}:registry=https://x.example/',
        '@b:registry=https://b.example/'
      )

      expect(registryTargetFor('@acme/secret')).toBeNull()
      expect(originOf('@b/pkg')).toBe('https://b.example')
      expect(originOf('lodash')).toBe('https://registry.npmjs.org')
      expect(npmConfigIssues()).toEqual([
        `a scope in ${join(app, '.npmrc')} uses \${INUP_TEST_UNSET}, which is not set, so scoped packages without a registry of their own are not looked up`,
      ])
    })

    it('sends an unscoped _auth only to the default registry it was written for', () => {
      write(join(root, 'home'), '_auth=dXNlcjpwYXNz', 'registry=https://home.example/')
      write(app, '@acme:registry=https://npm.acme.example/')

      expect(registryTargetFor('lodash')?.authHeader).toBe('Basic dXNlcjpwYXNz')
      expect(registryTargetFor('@acme/secret')?.authHeader).toBeUndefined()
    })

    it('does not send an unscoped _auth to another path or port of the same host', () => {
      write(
        app,
        '_auth=dXNlcjpwYXNz',
        'registry=https://npm.acme.example/ours',
        '@path:registry=https://npm.acme.example/theirs/',
        '@below:registry=https://npm.acme.example/ours/below/',
        '@above:registry=https://npm.acme.example/',
        '@port:registry=https://npm.acme.example:8443/ours/',
        '@plain:registry=http://npm.acme.example/ours/',
        '@same:registry=https://npm.acme.example/ours/'
      )

      const sent = ['path', 'below', 'above', 'port', 'plain', 'same'].filter(
        (scope) => registryTargetFor(`@${scope}/pkg`)?.authHeader
      )
      expect(sent).toEqual(['same'])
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

    it('sends no _auth that has a variable that is not set, or whose registry is unusable', () => {
      write(app, '_auth=${INUP_TEST_UNSET}', 'registry=https://npm.acme.example/')
      expect(registryTargetFor('lodash')?.authHeader).toBeUndefined()

      write(join(root, 'home'), '_auth=dXNlcjpwYXNz', 'registry=')
      write(app, 'registry=https://npm.acme.example/')
      useNpmConfigFrom(app, 'npm')
      expect(registryTargetFor('lodash')?.authHeader).toBeUndefined()
    })

    it('loads the config once for all scopes', () => {
      write(app, '@acme:registry=https://npm.acme.example/')
      registryTargetFor('lodash')
      write(app, '@acme:registry=https://changed.example/')

      expect(originOf('@acme/secret')).toBe('https://npm.acme.example')
    })

    it('remembers that a scope has no registry', () => {
      write(app, 'registry=')
      expect(registryTargetFor('lodash')).toBeNull()
      write(app, 'registry=https://npm.acme.example/')

      expect(registryTargetFor('lodash')).toBeNull()
    })
  })
})

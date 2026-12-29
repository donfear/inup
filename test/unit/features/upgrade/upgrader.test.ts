import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// No test spawns a real package manager: spawnSync backs the install and execSync the
// `<pm> --version` probe that runs after a "command not found" exit. Both succeed by default;
// tests override them to simulate a missing binary, spawn errors, signals, and exit codes.
const { execSyncMock, spawnSyncMock } = vi.hoisted(() => ({
  execSyncMock: vi.fn(),
  spawnSyncMock: vi.fn(),
}))
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, execSync: execSyncMock, spawnSync: spawnSyncMock }
})

// Real fs, except a test can arm the next writeFileSync to fail halfway like a full disk.
vi.mock('node:fs', async (importOriginal) => {
  const { withDiskFull } = await import('../../../helpers/disk-full')
  return withDiskFull(await importOriginal())
})

import { PackageUpgrader } from '../../../../src/features/upgrade/upgrader'
import { InstallPlaces } from '../../../../src/shared/install-places'
import type { PackageManagerInfo, PackageUpgradeChoice } from '../../../../src/shared/types'
import { diskFull } from '../../../helpers/disk-full'

const makePackageManager = (overrides: Partial<PackageManagerInfo> = {}): PackageManagerInfo => ({
  name: 'npm',
  displayName: 'npm',
  lockFile: 'package-lock.json',
  workspaceFile: null,
  installCommand: 'npm --version',
  color: null,
  ...overrides,
})

describe('PackageUpgrader', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'inup-upgrader-test-'))
    execSyncMock.mockReset().mockReturnValue('10.0.0\n')
    spawnSyncMock.mockReset().mockReturnValue({ status: 0, signal: null })
  })

  afterEach(() => {
    if (testDir && existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true })
    }
  })

  it('prints "No packages to upgrade" and returns when choices is empty', async () => {
    const upgrader = new PackageUpgrader(makePackageManager())
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(await upgrader.upgradePackages([])).toEqual([])
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('No packages to upgrade'))
    logSpy.mockRestore()
  })

  it('skips and warns when the target package.json does not exist', async () => {
    const missingPath = join(testDir, 'ghost', 'package.json')
    const upgrader = new PackageUpgrader(makePackageManager())
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const written = await upgrader.upgradePackages([
      {
        name: 'lodash',
        packageJsonPath: missingPath,
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^4.17.21',
        currentVersionSpecifier: '^4.17.20',
      },
    ])

    expect(written).toEqual([])
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('file not found'))
    expect(logSpy.mock.calls.join('\n')).not.toContain('Successfully upgraded')
    // Nothing was written, so there is nothing to install (and no directory to install in).
    expect(execSyncMock).not.toHaveBeenCalled()
    expect(spawnSyncMock).not.toHaveBeenCalled()
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('skips and warns when the dependency was removed since the scan', async () => {
    const pkgPath = join(testDir, 'package.json')
    const raw = '{"name":"fixture","dependencies":{"vue":"^3.0.0"}}'
    writeFileSync(pkgPath, raw)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const choice = (name: string, dependencyType: 'dependencies' | 'peerDependencies') => ({
      name,
      packageJsonPath: pkgPath,
      dependencyType,
      upgradeType: 'latest' as const,
      targetVersion: '^19.0.0',
      currentVersionSpecifier: '^18.0.0',
    })

    await new PackageUpgrader(makePackageManager(), { quiet: true }).upgradePackages([
      choice('react', 'dependencies'),
      choice('react-dom', 'peerDependencies'),
    ])

    const output = errorSpy.mock.calls.join('\n')
    errorSpy.mockRestore()
    expect(readFileSync(pkgPath, 'utf-8')).toBe(raw)
    expect(output).toContain(`Skipped react (dependencies) - no longer in ${pkgPath}`)
    expect(output).toContain(`Skipped react-dom (peerDependencies) - no longer in ${pkgPath}`)
    expect(output).toContain('Upgraded 0 dependencies')
    expect(output).not.toContain('Successfully upgraded')
  })

  it('counts unique package names (not choices) in the success message', async () => {
    const pkgPath = join(testDir, 'package.json')
    writeFileSync(
      pkgPath,
      `${JSON.stringify(
        {
          name: 'fixture',
          dependencies: { lodash: '^4.0.0' },
          devDependencies: { lodash: '^4.0.0' },
        },
        null,
        2
      )}\n`
    )

    const upgrader = new PackageUpgrader(makePackageManager())
    const messages: string[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => messages.push(m))

    await upgrader.upgradePackages([
      {
        name: 'lodash',
        packageJsonPath: pkgPath,
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^4.17.21',
        currentVersionSpecifier: '^4.0.0',
      },
      {
        name: 'lodash',
        packageJsonPath: pkgPath,
        dependencyType: 'devDependencies',
        upgradeType: 'range',
        targetVersion: '^4.17.21',
        currentVersionSpecifier: '^4.0.0',
      },
    ])

    expect(messages.find((m) => m.includes('Successfully upgraded'))).toMatch('1 package(s)')
    logSpy.mockRestore()
  })

  it('updates peer and optional dependency selections in their original sections', async () => {
    testDir = mkdtempSync(join(tmpdir(), 'inup-upgrader-test-'))
    const packageJsonPath = join(testDir, 'package.json')

    writeFileSync(
      packageJsonPath,
      `${JSON.stringify(
        {
          name: 'fixture',
          dependencies: {
            react: '^18.2.0',
          },
          peerDependencies: {
            react: '^18.2.0',
          },
          optionalDependencies: {
            fsevents: '^2.3.2',
          },
        },
        null,
        2
      )}\n`
    )

    const packageManager: PackageManagerInfo = {
      name: 'npm',
      displayName: 'npm',
      lockFile: 'package-lock.json',
      workspaceFile: null,
      installCommand: 'npm --version',
      color: null,
    }

    const choices: PackageUpgradeChoice[] = [
      {
        name: 'react',
        packageJsonPath,
        dependencyType: 'peerDependencies',
        upgradeType: 'latest',
        targetVersion: '^19.0.0',
        currentVersionSpecifier: '^18.2.0',
      },
      {
        name: 'fsevents',
        packageJsonPath,
        dependencyType: 'optionalDependencies',
        upgradeType: 'range',
        targetVersion: '^2.3.3',
        currentVersionSpecifier: '^2.3.2',
      },
    ]

    const upgrader = new PackageUpgrader(packageManager)
    await upgrader.upgradePackages(choices)

    const updatedPackageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'))

    expect(updatedPackageJson.dependencies.react).toBe('^18.2.0')
    expect(updatedPackageJson.peerDependencies.react).toBe('^19.0.0')
    expect(updatedPackageJson.optionalDependencies.fsevents).toBe('^2.3.3')
  })

  describe('format preservation', () => {
    it('preserves tab indentation and the absence of a trailing newline', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw = '{\n\t"name": "fixture",\n\t"dependencies": {\n\t\t"lodash": "^4.0.0"\n\t}\n}'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.0.0',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(
        '{\n\t"name": "fixture",\n\t"dependencies": {\n\t\t"lodash": "^4.17.21"\n\t}\n}'
      )
      logSpy.mockRestore()
    })

    it('preserves 4-space indentation, the trailing newline, and the ~/exact operators written', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw =
        '{\n' +
        '    "name": "fixture",\n' +
        '    "dependencies": {\n' +
        '        "lodash": "~4.0.0",\n' +
        '        "chalk": "5.0.0"\n' +
        '    }\n' +
        '}\n'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '~4.17.21',
          currentVersionSpecifier: '~4.0.0',
        },
        {
          name: 'chalk',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'latest',
          targetVersion: '5.3.0',
          currentVersionSpecifier: '5.0.0',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(
        '{\n' +
          '    "name": "fixture",\n' +
          '    "dependencies": {\n' +
          '        "lodash": "~4.17.21",\n' +
          '        "chalk": "5.3.0"\n' +
          '    }\n' +
          '}\n'
      )
      logSpy.mockRestore()
    })

    it('leaves the file byte-identical when the chosen version already matches on disk', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw = '{\n  "name": "fixture",\n  "dependencies": {\n    "lodash": "^4.17.21"\n  }\n}\n'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.17.21',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(raw)
      logSpy.mockRestore()
    })

    it('preserves CRLF line endings instead of silently rewriting the file to LF', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw =
        '{\r\n' +
        '  "name": "fixture",\r\n' +
        '  "dependencies": {\r\n' +
        '    "lodash": "^4.0.0"\r\n' +
        '  }\r\n' +
        '}\r\n'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.0.0',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(
        '{\r\n' +
          '  "name": "fixture",\r\n' +
          '  "dependencies": {\r\n' +
          '    "lodash": "^4.17.21"\r\n' +
          '  }\r\n' +
          '}\r\n'
      )
      logSpy.mockRestore()
    })

    it('leaves a CRLF file byte-identical when the chosen version already matches on disk', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw =
        '{\r\n  "name": "fixture",\r\n  "dependencies": {\r\n    "lodash": "^4.17.21"\r\n  }\r\n}\r\n'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.17.21',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(raw)
      logSpy.mockRestore()
    })

    it('upgrades a manifest saved with a byte order mark and keeps the mark', async () => {
      const pkgPath = join(testDir, 'package.json')
      const raw =
        '\uFEFF{\r\n' +
        '    "name": "fixture",\r\n' +
        '    "dependencies": {\r\n' +
        '        "lodash": "^4.0.0",\r\n' +
        '        "legacy": null\r\n' +
        '    }\r\n' +
        '}'
      writeFileSync(pkgPath, raw)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.0.0',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(raw.replace('^4.0.0', '^4.17.21'))
      logSpy.mockRestore()
    })
  })

  it('logs the package directory, not the package.json file path (Windows-safe dirname)', async () => {
    const pkgPath = join(testDir, 'package.json')
    writeFileSync(
      pkgPath,
      `${JSON.stringify({ name: 'fixture', dependencies: { lodash: '^4.0.0' } }, null, 2)}\n`
    )

    // quiet mode logs plainly to stderr — no spinner frames to fish through
    const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await upgrader.upgradePackages([
      {
        name: 'lodash',
        packageJsonPath: pkgPath,
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^4.17.21',
        currentVersionSpecifier: '^4.0.0',
      },
    ])

    const upgraded = errSpy.mock.calls
      .map((call) => String(call[0]))
      .find((line) => line.includes('Upgraded'))
    expect(upgraded).toContain(`in ${testDir}`)
    expect(upgraded).not.toContain('package.json')
    errSpy.mockRestore()
  })

  describe('pnpm catalog entries', () => {
    const WORKSPACE_YAML = `# workspace layout
packages:
  - packages/*

catalog:
  react: ^18.2.0
  lodash: ^4.17.0 # untouched

catalogs:
  react19:
    react: ^19.0.0
`

    it('writes catalog upgrades into pnpm-workspace.yaml, preserving comments', async () => {
      const yamlPath = join(testDir, 'pnpm-workspace.yaml')
      writeFileSync(yamlPath, WORKSPACE_YAML)

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'react',
          packageJsonPath: yamlPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^18.3.1',
          currentVersionSpecifier: '^18.2.0',
          catalog: 'default',
        },
        {
          name: 'react',
          packageJsonPath: yamlPath,
          dependencyType: 'dependencies',
          upgradeType: 'latest',
          targetVersion: '^19.2.0',
          currentVersionSpecifier: '^19.0.0',
          catalog: 'react19',
        },
      ])

      const raw = readFileSync(yamlPath, 'utf-8')
      expect(raw).toContain('react: ^18.3.1')
      expect(raw).toContain('react: ^19.2.0')
      expect(raw).toContain('# workspace layout')
      expect(raw).toContain('lodash: ^4.17.0 # untouched')
      logSpy.mockRestore()
    })

    it.each([{ quiet: false }, { quiet: true }])(
      'never claims an entry that vanished from the file was upgraded ($quiet)',
      async ({ quiet }) => {
        const yamlPath = join(testDir, 'pnpm-workspace.yaml')
        writeFileSync(yamlPath, WORKSPACE_YAML)
        const messages: string[] = []
        const record = (message: unknown) =>
          messages.push(stripVTControlCharacters(String(message)))
        const logSpy = vi.spyOn(console, 'log').mockImplementation(record)
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(record)
        const choice = (name: string, targetVersion: string) => ({
          name,
          packageJsonPath: yamlPath,
          dependencyType: 'dependencies' as const,
          upgradeType: 'range' as const,
          targetVersion,
          currentVersionSpecifier: '^1.0.0',
          catalog: 'default',
        })

        try {
          const upgrader = new PackageUpgrader(makePackageManager(), { quiet })
          const react = choice('react', '^18.3.1')
          expect(await upgrader.upgradePackages([react, choice('gone', '^1.1.0')])).toEqual([react])
          expect(messages).toContain(`⚠️  Skipped gone (catalog) - no longer in ${yamlPath}`)
          expect(messages.some((m) => m.includes('✓ gone'))).toBe(false)
          expect(messages.some((m) => m.includes('✓ react (catalog) → ^18.3.1'))).toBe(true)
          expect(messages.at(-1)).toContain('Successfully upgraded 1 package(s)!')

          messages.length = 0
          expect(await upgrader.upgradePackages([choice('gone', '^1.1.0')])).toEqual([])
          expect(messages.at(-1)).not.toContain('Successfully upgraded')

          // Gone from one catalog, still in the other.
          messages.length = 0
          writeFileSync(yamlPath, 'catalogs:\n  react19:\n    react: ^19.0.0\n')
          await upgrader.upgradePackages([
            choice('react', '^18.3.1'),
            { ...choice('react', '^19.1.0'), catalog: 'react19' },
          ])
          expect(messages).toContain(`⚠️  Skipped react (catalog) - no longer in ${yamlPath}`)
          expect(messages.some((m) => m.includes('✓ react (catalog:react19) → ^19.1.0'))).toBe(true)
        } finally {
          logSpy.mockRestore()
          errorSpy.mockRestore()
        }
      }
    )

    it('routes mixed selections to package.json and pnpm-workspace.yaml respectively', async () => {
      const yamlPath = join(testDir, 'pnpm-workspace.yaml')
      const pkgPath = join(testDir, 'package.json')
      writeFileSync(yamlPath, WORKSPACE_YAML)
      writeFileSync(
        pkgPath,
        `${JSON.stringify({ name: 'fixture', dependencies: { zod: '^3.0.0' } }, null, 2)}\n`
      )

      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      await upgrader.upgradePackages([
        {
          name: 'zod',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^3.25.0',
          currentVersionSpecifier: '^3.0.0',
        },
        {
          name: 'react',
          packageJsonPath: yamlPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^18.3.1',
          currentVersionSpecifier: '^18.2.0',
          catalog: 'default',
        },
      ])

      expect(JSON.parse(readFileSync(pkgPath, 'utf-8')).dependencies.zod).toBe('^3.25.0')
      const raw = readFileSync(yamlPath, 'utf-8')
      expect(raw).toContain('react: ^18.3.1')
      // The YAML file must never be touched by the JSON writer.
      expect(raw).toContain('packages:')
      logSpy.mockRestore()
    })
  })

  it('reports and rethrows when pnpm-workspace.yaml cannot be read for a catalog write', async () => {
    // A directory named pnpm-workspace.yaml passes the existsSync guard but
    // fails the read — the failure must surface, not be swallowed.
    const yamlPath = join(testDir, 'pnpm-workspace.yaml')
    mkdirSync(yamlPath)

    const upgrader = new PackageUpgrader(makePackageManager())
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      upgrader.upgradePackages([
        {
          name: 'react',
          packageJsonPath: yamlPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^18.3.1',
          currentVersionSpecifier: '^18.2.0',
          catalog: 'default',
        },
      ])
    ).rejects.toThrow()

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error:'))
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('skips catalog writes cleanly when pnpm-workspace.yaml has vanished', async () => {
    const missingYaml = join(testDir, 'gone', 'pnpm-workspace.yaml')

    const upgrader = new PackageUpgrader(makePackageManager())
    const messages: string[] = []
    const logSpy = vi.spyOn(console, 'log').mockImplementation((m: string) => messages.push(m))

    const written = await upgrader.upgradePackages([
      {
        name: 'react',
        packageJsonPath: missingYaml,
        dependencyType: 'dependencies',
        upgradeType: 'range',
        targetVersion: '^18.3.1',
        currentVersionSpecifier: '^18.2.0',
        catalog: 'default',
      },
    ])

    expect(written).toEqual([])
    expect(messages.some((m) => m.includes('file not found'))).toBe(true)
    expect(messages.join('\n')).not.toContain('Successfully upgraded')
    logSpy.mockRestore()
  })

  it('reports and rethrows when a package.json cannot be parsed', async () => {
    const pkgPath = join(testDir, 'package.json')
    writeFileSync(pkgPath, '{malformed json')

    const upgrader = new PackageUpgrader(makePackageManager())
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.0.0',
        },
      ])
    ).rejects.toThrow()

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error:'))
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('routes its own progress to stderr in quiet mode', async () => {
    const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await upgrader.upgradePackages([])

    expect(logSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('No packages to upgrade'))
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  describe('install failure handling', () => {
    const writeFixture = (dir: string) => {
      mkdirSync(dir, { recursive: true })
      const pkgPath = join(dir, 'package.json')
      writeFileSync(
        pkgPath,
        `${JSON.stringify({ name: 'fixture', dependencies: { lodash: '^4.0.0' } }, null, 2)}\n`
      )
      return pkgPath
    }
    const makeChoice = (pkgPath: string): PackageUpgradeChoice => ({
      name: 'lodash',
      packageJsonPath: pkgPath,
      dependencyType: 'dependencies',
      upgradeType: 'range',
      targetVersion: '^4.17.21',
      currentVersionSpecifier: '^4.0.0',
    })

    it('throws the spawn error when the install cannot start', async () => {
      const pkgPath = writeFixture(testDir)
      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ error: new Error('spawn failed') })

      try {
        await expect(upgrader.upgradePackages([makeChoice(pkgPath)])).rejects.toThrow(
          'spawn failed'
        )
      } finally {
        logSpy.mockRestore()
      }
    })

    it('reports the signal when the install is killed', async () => {
      const pkgPath = writeFixture(testDir)
      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: null, signal: 'SIGKILL' })

      try {
        await expect(upgrader.upgradePackages([makeChoice(pkgPath)])).rejects.toThrow(
          'terminated by signal SIGKILL'
        )
      } finally {
        logSpy.mockRestore()
      }
    })

    it('reports the exit code when the install fails', async () => {
      const pkgPath = writeFixture(testDir)
      const upgrader = new PackageUpgrader(makePackageManager())
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 3, signal: null })

      try {
        await expect(upgrader.upgradePackages([makeChoice(pkgPath)])).rejects.toThrow(
          'exited with code 3'
        )
      } finally {
        logSpy.mockRestore()
      }
    })

    it('redirects the install stdout to stderr in quiet mode', async () => {
      const pkgPath = writeFixture(testDir)
      const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 0, signal: null })

      try {
        await upgrader.upgradePackages([makeChoice(pkgPath)])
        const installCall = spawnSyncMock.mock.calls.at(-1)
        expect(installCall?.[1]).toMatchObject({ stdio: ['inherit', 2, 'inherit'] })
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('reports success only once the install has finished', async () => {
      const pkgPath = writeFixture(testDir)
      const messages: string[] = []
      const logSpy = vi.spyOn(console, 'log').mockImplementation((m) => messages.push(String(m)))
      let loggedBeforeInstall: string[] = []
      spawnSyncMock.mockImplementationOnce(() => {
        loggedBeforeInstall = [...messages]
        return { status: 0, signal: null }
      })

      try {
        await new PackageUpgrader(makePackageManager()).upgradePackages([makeChoice(pkgPath)])
        expect(loggedBeforeInstall.join('\n')).not.toContain('Successfully upgraded')
        expect(messages.at(-1)).toContain('Successfully upgraded 1 package(s)')
      } finally {
        logSpy.mockRestore()
      }
    })

    it('never reports success when the install fails', async () => {
      const pkgPath = writeFixture(testDir)
      const messages: string[] = []
      const logSpy = vi.spyOn(console, 'log').mockImplementation((m) => messages.push(String(m)))
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null })

      try {
        await expect(
          new PackageUpgrader(makePackageManager()).upgradePackages([makeChoice(pkgPath)])
        ).rejects.toThrow()
        expect(messages.join('\n')).not.toContain('Successfully upgraded')
      } finally {
        logSpy.mockRestore()
      }
    })

    it('installs without probing the package manager first', async () => {
      const pkgPath = writeFixture(testDir)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      try {
        await new PackageUpgrader(makePackageManager()).upgradePackages([makeChoice(pkgPath)])
        expect(spawnSyncMock).toHaveBeenCalledTimes(1)
        expect(execSyncMock).not.toHaveBeenCalled()
      } finally {
        logSpy.mockRestore()
      }
    })

    // 127 is what sh exits with for an unknown command, 9009 what cmd.exe does.
    it.each([127, 9009])(
      'fails, naming the directory and command, when the package manager is not installed (shell exit %i)',
      async (status) => {
        const pkgPath = writeFixture(testDir)
        const upgrader = new PackageUpgrader(
          makePackageManager({ name: 'bun', displayName: 'bun', installCommand: 'bun install' })
        )
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        spawnSyncMock.mockReturnValueOnce({ status, signal: null })
        execSyncMock.mockImplementationOnce(() => {
          throw new Error('bun: command not found')
        })

        try {
          const error = await upgrader.upgradePackages([makeChoice(pkgPath)]).catch((e) => e)
          expect(error).toBeInstanceOf(Error)
          expect(error.message).toContain('bun is not installed')
          expect(error.message).toContain(testDir)
          expect(error.message).toContain('bun install')
          expect(execSyncMock).toHaveBeenCalledWith(
            'bun --version',
            expect.objectContaining({ cwd: testDir })
          )
          // The manifest stays written — only the lockfile is behind.
          expect(JSON.parse(readFileSync(pkgPath, 'utf-8')).dependencies.lodash).toBe('^4.17.21')
        } finally {
          logSpy.mockRestore()
        }
      }
    )

    it('reports exit code 127 as is when the package manager is installed', async () => {
      // npm and bun exit 127 when a lifecycle script's own command is missing.
      const pkgPath = writeFixture(testDir)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 127, signal: null })

      try {
        const error = await new PackageUpgrader(makePackageManager())
          .upgradePackages([makeChoice(pkgPath)])
          .catch((e) => e)
        expect(execSyncMock).toHaveBeenCalledTimes(1)
        expect(error.message).toContain('exited with code 127')
        expect(error.message).not.toContain('is not installed')
      } finally {
        logSpy.mockRestore()
      }
    })

    it('does not probe the package manager after an ordinary install failure', async () => {
      const pkgPath = writeFixture(testDir)
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null })

      try {
        const error = await new PackageUpgrader(makePackageManager())
          .upgradePackages([makeChoice(pkgPath)])
          .catch((e) => e)
        expect(error.message).toContain('exited with code 1')
        expect(execSyncMock).not.toHaveBeenCalled()
      } finally {
        logSpy.mockRestore()
      }
    })

    it('names the directory and the command to rerun when the install exits non-zero', async () => {
      const pkgPath = writeFixture(testDir)
      const upgrader = new PackageUpgrader(
        makePackageManager({ installCommand: 'npm install', writeInstallCommand: 'npm install' })
      )
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null })

      try {
        const error = await upgrader.upgradePackages([makeChoice(pkgPath)]).catch((e) => e)
        expect(error.message).toContain(testDir)
        expect(error.message).toContain('Run `npm install`')
      } finally {
        logSpy.mockRestore()
      }
    })

    it('installs once in each independent project root, in a stable order', async () => {
      const second = writeFixture(join(testDir, 'examples', 'b'))
      const first = writeFixture(join(testDir, 'examples', 'a'))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      try {
        await new PackageUpgrader(makePackageManager()).upgradePackages([
          makeChoice(second),
          makeChoice(first),
          { ...makeChoice(first), dependencyType: 'devDependencies' },
        ])
        expect(spawnSyncMock.mock.calls.map((call) => call[1].cwd)).toEqual([
          dirname(first),
          dirname(second),
        ])
      } finally {
        logSpy.mockRestore()
      }
    })

    it('installs once at the workspace root for workspace members', async () => {
      writeFileSync(
        join(testDir, 'package.json'),
        JSON.stringify({ name: 'root', workspaces: ['packages/*'] })
      )
      const x = writeFixture(join(testDir, 'packages', 'x'))
      const y = writeFixture(join(testDir, 'packages', 'y'))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

      try {
        await new PackageUpgrader(makePackageManager()).upgradePackages([
          makeChoice(x),
          makeChoice(y),
        ])
        expect(spawnSyncMock).toHaveBeenCalledTimes(1)
        expect(spawnSyncMock.mock.calls[0][1].cwd).toBe(testDir)
      } finally {
        logSpy.mockRestore()
      }
    })

    it('still installs the other roots when one fails, then reports each failed one', async () => {
      const failing = writeFixture(join(testDir, 'a'))
      const passing = writeFixture(join(testDir, 'b'))
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null })

      try {
        const error = await new PackageUpgrader(makePackageManager())
          .upgradePackages([makeChoice(failing), makeChoice(passing)])
          .catch((e) => e)
        expect(spawnSyncMock).toHaveBeenCalledTimes(2)
        expect(error.message).toContain(dirname(failing))
        expect(error.message).not.toContain(dirname(passing))
      } finally {
        logSpy.mockRestore()
      }
    })

    describe('in projects with other package managers', () => {
      let log: ReturnType<typeof vi.spyOn>
      const ran = () =>
        spawnSyncMock.mock.calls.map(([command, { cwd }]) => `${command} in ${basename(cwd)}`)

      beforeEach(() => {
        log = vi.spyOn(console, 'log').mockImplementation(() => {})
      })
      afterEach(() => log.mockRestore())

      const project = (name: string, lockfile: string, content = '') => {
        const manifest = writeFixture(join(testDir, name))
        writeFileSync(join(testDir, name, lockfile), content)
        return makeChoice(manifest)
      }

      it('uses that of each project, or what the scan went by', async () => {
        const choices = [project('a', 'yarn.lock'), project('b', 'bun.lock')]
        await new PackageUpgrader(makePackageManager()).upgradePackages(choices)
        expect(ran()).toEqual(['yarn install --no-immutable in a', 'bun install in b'])

        spawnSyncMock.mockClear()
        const places = new InstallPlaces(makePackageManager(), { forAll: true })
        await new PackageUpgrader(makePackageManager(), { places }).upgradePackages(choices)
        expect(ran()).toEqual(['npm --version in a', 'npm --version in b'])
      })

      it('installs a workspace before the folder that has a lockfile of its own as well', async () => {
        const root = writeFixture(testDir)
        writeFileSync(root, '{"workspaces":["packages/*","!packages/old"]}')
        writeFileSync(join(testDir, 'yarn.lock'), '# yarn lockfile v1\n')
        const excluded = project('packages/old', 'yarn.lock', '# yarn lockfile v1\n')
        await new PackageUpgrader(makePackageManager()).upgradePackages([excluded])
        const yarn = 'yarn install --no-immutable in'
        expect(ran()).toEqual([`${yarn} ${basename(testDir)}`, `${yarn} old`])
      })

      it('names each command with its folders, and asks for the one that is missing', async () => {
        const choices = [
          project('a', 'yarn.lock'),
          project('b', 'bun.lock'),
          project('c', 'yarn.lock'),
        ]
        spawnSyncMock.mockReturnValue({ status: 127, signal: null })
        execSyncMock.mockImplementation((command: string) => {
          if (command === 'bun --version') throw new Error('bun: command not found')
        })
        const { message } = await new PackageUpgrader(makePackageManager())
          .upgradePackages(choices)
          .catch((e) => e)
        const yarn = 'yarn install --no-immutable'
        expect(message).toBe(
          [
            `Upgrades were written, but the install did not finish, so the lockfile is out of date. Run \`${yarn}\` in:`,
            `  ${join(testDir, 'a')} (${yarn} exited with code 127)`,
            `  ${join(testDir, 'c')} (${yarn} exited with code 127)`,
            'Run `bun install` in:',
            `  ${join(testDir, 'b')} (bun is not installed)`,
          ].join('\n')
        )
      })

      it('starts none where Yarn would refuse to, and says what to do', async () => {
        const root = project('repo', 'yarn.lock', '__metadata:\n  version: 8\n')
        const inside = makeChoice(writeFixture(join(testDir, 'repo', 'tools', 'x')))
        await new PackageUpgrader(makePackageManager()).upgradePackages([root, inside])
        expect(ran()).toEqual(['yarn install --no-immutable in repo'])
        const lines = log.mock.calls.map(([line]: unknown[]) => String(line))
        expect(lines.filter((line: string) => line.includes('No install in'))).toEqual([
          expect.stringMatching(/tools.x: .*create an empty yarn\.lock in it\.$/),
        ])
      })

      it('leaves out what was never installed, and says so in one line for the run', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        const member = makeChoice(writeFixture(join(testDir, 'packages', 'a')))
        const templates = ['g', 'f', 'e', 'd', 'c', 'b'].map((name) =>
          makeChoice(writeFixture(join(testDir, 'templates', name)))
        )
        const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir })
        const choices = [...templates, member]
        expect(upgrader.filesWrittenBy(choices)).toEqual([
          ...choices.map((choice) => choice.packageJsonPath),
          join(testDir, 'package-lock.json'),
        ])

        const said = () =>
          log.mock.calls.flat().filter((line) => /not installed/i.test(String(line)))
        await upgrader.upgradePackages(choices)
        expect(ran()).toEqual([`npm --version in ${basename(testDir)}`])
        const names = ['b', 'c', 'd', 'e', 'f'].map((name) => `templates/${name}`).join(', ')
        expect(said().map((line) => stripVTControlCharacters(String(line)).trim())).toEqual([
          `ℹ️  Not installed: 6 projects that were never installed before (${names} and 1 more)`,
        ])
        expect(readFileSync(templates[0].packageJsonPath, 'utf-8')).toContain('^4.17.21')

        // Whatever was left there in the meantime.
        writeFileSync(join(testDir, 'templates', 'b', 'package-lock.json'), '{}')
        await upgrader.reinstall(choices)
        await upgrader.upgradePackages([templates[5]])
        expect(ran()).toHaveLength(2)
        expect(said()).toHaveLength(1)
      })

      it('names them in the order of the files, as the reports do', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        const templates = ['a-b', 'a/x'].map((name) =>
          makeChoice(writeFixture(join(testDir, 'templates', name)))
        )
        const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir })
        await upgrader.upgradePackages(templates)
        const said = log.mock.calls.flat().map(String).join('\n')
        expect(said).toContain('(templates/a/x, templates/a-b)')
      })

      it('does not call a project never installed where the lockfile cannot tell', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        writeFileSync(join(testDir, 'yarn.lock'), '# yarn lockfile v1\n')
        const templates = ['b', 'a'].map((name) =>
          makeChoice(writeFixture(join(testDir, 'templates', name)))
        )
        const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir })
        await upgrader.upgradePackages(templates)
        await upgrader.reinstall(templates)

        expect(ran()).toEqual([])
        const said = log.mock.calls
          .flat()
          .filter((line) => /not installed|never/i.test(String(line)))
        expect(said.map((line) => stripVTControlCharacters(String(line)).trim())).toEqual([
          "ℹ️  Not installed: 2 projects that the workspace doesn't seem to list (templates/a, templates/b). Its lockfile doesn't name its projects: if one of these is part of it, run the install at the workspace's root.",
        ])
      })

      it('starts npm in a member of a workspace that is a member itself', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        const inner = join(testDir, 'packages', 'inner')
        const members = ['b', 'a'].map((name) => makeChoice(writeFixture(join(inner, 'lib', name))))
        writeFileSync(join(inner, 'package.json'), '{"workspaces":["lib/*"]}')
        writeFileSync(join(inner, 'package-lock.json'), '{}')
        const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir })
        spawnSyncMock.mockReturnValue({ status: 1, signal: null })

        // In packages/inner, npm installs the workspace above it.
        expect(upgrader.filesWrittenBy(members)).toContain(join(inner, 'package-lock.json'))
        const { message } = await upgrader.upgradePackages(members).catch((e) => e)
        expect(ran()).toEqual(['npm install in b'])
        expect(message).toContain(`${join(inner, 'lib', 'b')} (npm install exited`)
      })

      it('names the projects and not their workspace when that was never installed', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        const inner = makeChoice(writeFixture(join(testDir, 'packages', 'inner')))
        const member = makeChoice(writeFixture(join(testDir, 'packages', 'inner', 'lib', 'a')))
        const manifest = JSON.parse(readFileSync(inner.packageJsonPath, 'utf-8'))
        writeFileSync(inner.packageJsonPath, JSON.stringify({ ...manifest, workspaces: ['lib/*'] }))
        const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir })
        await upgrader.upgradePackages([member, inner])
        expect(ran()).toEqual([`npm --version in ${basename(testDir)}`])
        expect(log.mock.calls.join('\n')).toContain(
          'Not installed: 1 project that was never installed before (packages/inner/lib/a)'
        )
      })

      it('says it on stderr in quiet mode, also when an install fails', async () => {
        writeFileSync(join(testDir, 'package.json'), '{"workspaces":["packages/*"]}')
        const member = makeChoice(writeFixture(join(testDir, 'packages', 'a')))
        const template = makeChoice(writeFixture(join(testDir, 'template')))
        spawnSyncMock.mockReturnValue({ status: 1, signal: null })
        const error = vi.spyOn(console, 'error').mockImplementation(() => {})
        try {
          const upgrader = new PackageUpgrader(makePackageManager(), { cwd: testDir, quiet: true })
          const { message } = await upgrader.upgradePackages([member, template]).catch((e) => e)
          expect(message).toContain('the install did not finish')
          expect(message).not.toContain('template')
          expect(error.mock.calls.join('\n')).toContain(
            'Not installed: 1 project that was never installed before (template)'
          )
          expect(log).not.toHaveBeenCalled()
        } finally {
          error.mockRestore()
        }
      })

      it('counts every lockfile that is there among the files it can write', () => {
        writeFileSync(join(testDir, 'pnpm-workspace.yaml'), 'packages: [packages/*]')
        const member = project(join('packages', 'a'), 'pnpm-lock.yaml')
        const oldBun = project('b', 'bun.lockb')
        expect(new PackageUpgrader(makePackageManager()).filesWrittenBy([member, oldBun])).toEqual([
          member.packageJsonPath,
          oldBun.packageJsonPath,
          join(testDir, 'b', 'bun.lock'),
          join(testDir, 'b', 'bun.lockb'),
          join(testDir, 'packages', 'a', 'pnpm-lock.yaml'),
          join(testDir, 'pnpm-lock.yaml'),
        ])
      })
    })

    it('names every file an upgrade can write: the manifests and each install root lockfile', () => {
      const workspace = join(testDir, 'workspace')
      mkdirSync(workspace)
      writeFileSync(
        join(workspace, 'package.json'),
        JSON.stringify({ name: 'root', workspaces: ['packages/*'] })
      )
      const x = writeFixture(join(workspace, 'packages', 'x'))
      const y = writeFixture(join(workspace, 'packages', 'y'))
      const standalone = writeFixture(join(testDir, 'demo'))

      const files = new PackageUpgrader(makePackageManager()).filesWrittenBy([
        makeChoice(x),
        makeChoice(y),
        makeChoice(x),
        makeChoice(standalone),
      ])

      expect(files).toEqual([
        x,
        y,
        standalone,
        join(testDir, 'demo', 'package-lock.json'),
        join(workspace, 'package-lock.json'),
      ])
    })
  })

  describe('quiet catalog upgrades', () => {
    it('logs catalog success without a spinner in quiet mode', async () => {
      const workspacePath = join(testDir, 'pnpm-workspace.yaml')
      writeFileSync(workspacePath, 'catalog:\n  react: ^18.0.0\n')
      const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 0, signal: null })

      try {
        await upgrader.upgradePackages([
          {
            name: 'react',
            packageJsonPath: workspacePath,
            dependencyType: 'dependencies',
            upgradeType: 'latest',
            targetVersion: '^19.0.0',
            currentVersionSpecifier: '^18.0.0',
            catalog: 'default',
          },
        ])

        expect(readFileSync(workspacePath, 'utf-8')).toContain('react: ^19.0.0')
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('Upgraded 1 catalog entry')
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('logs catalog failure without a spinner in quiet mode', async () => {
      const workspacePath = join(testDir, 'pnpm-workspace.yaml')
      writeFileSync(workspacePath, 'catalog:\n  react: ^18.0.0\n')
      chmodSync(workspacePath, 0o000)
      const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      try {
        await expect(
          upgrader.upgradePackages([
            {
              name: 'react',
              packageJsonPath: workspacePath,
              dependencyType: 'dependencies',
              upgradeType: 'latest',
              targetVersion: '^19.0.0',
              currentVersionSpecifier: '^18.0.0',
              catalog: 'default',
            },
          ])
        ).rejects.toThrow()
        expect(errorSpy.mock.calls.flat().join('\n')).toContain('Failed to upgrade catalog entries')
      } finally {
        chmodSync(workspacePath, 0o644)
        errorSpy.mockRestore()
      }
    })
  })

  it('skips the file write when the dependency is already at the target version', async () => {
    const pkgPath = join(testDir, 'package.json')
    const original = `${JSON.stringify({ name: 'fixture', dependencies: { lodash: '^4.17.21' } }, null, 2)}\n`
    writeFileSync(pkgPath, original)
    const upgrader = new PackageUpgrader(makePackageManager())
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    spawnSyncMock.mockReturnValueOnce({ status: 0, signal: null })

    try {
      await upgrader.upgradePackages([
        {
          name: 'lodash',
          packageJsonPath: pkgPath,
          dependencyType: 'dependencies',
          upgradeType: 'range',
          targetVersion: '^4.17.21',
          currentVersionSpecifier: '^4.17.21',
        },
      ])

      expect(readFileSync(pkgPath, 'utf-8')).toBe(original)
    } finally {
      logSpy.mockRestore()
    }
  })

  it('leaves package.json intact when the disk fills up mid-write', async () => {
    const pkgPath = join(testDir, 'package.json')
    const original = `${JSON.stringify({ name: 'fixture', dependencies: { lodash: '^4.17.20' } }, null, 2)}\n`
    writeFileSync(pkgPath, original)
    const upgrader = new PackageUpgrader(makePackageManager())
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      diskFull.armed = true
      await expect(
        upgrader.upgradePackages([
          {
            name: 'lodash',
            packageJsonPath: pkgPath,
            dependencyType: 'dependencies',
            upgradeType: 'range',
            targetVersion: '^4.17.21',
            currentVersionSpecifier: '^4.17.20',
          },
        ])
      ).rejects.toThrow('ENOSPC')

      // The failed write never touched the real file, and left no temp file behind.
      expect(readFileSync(pkgPath, 'utf-8')).toBe(original)
      expect(readdirSync(testDir)).toEqual(['package.json'])
    } finally {
      diskFull.armed = false
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })

  it('logs a plain failure without a spinner when a quiet upgrade throws', async () => {
    const pkgPath = join(testDir, 'package.json')
    writeFileSync(pkgPath, 'this is not json {')
    const upgrader = new PackageUpgrader(makePackageManager(), { quiet: true })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      await expect(
        upgrader.upgradePackages([
          {
            name: 'lodash',
            packageJsonPath: pkgPath,
            dependencyType: 'dependencies',
            upgradeType: 'range',
            targetVersion: '^4.17.21',
            currentVersionSpecifier: '^4.0.0',
          },
        ])
      ).rejects.toThrow()
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('Failed to upgrade dependencies')
    } finally {
      errorSpy.mockRestore()
    }
  })

  describe('global packages', () => {
    const globalChoice = (name: string, targetVersion: string): PackageUpgradeChoice => ({
      name,
      packageJsonPath: join(testDir, 'package.json'),
      dependencyType: 'dependencies',
      upgradeType: 'latest',
      targetVersion,
      currentVersionSpecifier: '^1.0.0',
    })

    it('installs every chosen version globally, pinned, and writes no file', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      const upgrader = new PackageUpgrader(makePackageManager({ name: 'pnpm' }), { global: true })

      await upgrader.upgradePackages([
        globalChoice('typescript', '^6.0.0'),
        globalChoice('zx', '9.1.0'),
      ])

      expect(spawnSyncMock).toHaveBeenCalledTimes(1)
      expect(spawnSyncMock.mock.calls[0][0]).toBe('pnpm add -g typescript@6.0.0 zx@9.1.0')
      expect(spawnSyncMock.mock.calls[0][1]).toMatchObject({ cwd: testDir })
      expect(readdirSync(testDir)).toEqual([])
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining('Successfully upgraded 2 global package(s)')
      )
      logSpy.mockRestore()
    })

    it('fails when the global install does', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
      spawnSyncMock.mockReturnValueOnce({ status: 1, signal: null })
      const upgrader = new PackageUpgrader(makePackageManager(), { global: true })

      await expect(
        upgrader.upgradePackages([globalChoice('typescript', '~6.0.1')])
      ).rejects.toThrow(
        'The global install did not finish (npm install -g typescript@6.0.1 exited with code 1).'
      )
      logSpy.mockRestore()
    })
  })

  it('reinstalls the projects the choices touch, for a verified upgrade that put files back', async () => {
    const manifest = join(testDir, 'package.json')
    writeFileSync(manifest, '{}')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    await new PackageUpgrader(makePackageManager()).reinstall([
      {
        name: 'lodash',
        packageJsonPath: manifest,
        dependencyType: 'dependencies',
        upgradeType: 'latest',
        targetVersion: '^5.0.0',
        currentVersionSpecifier: '^4.0.0',
      },
    ])

    expect(spawnSyncMock).toHaveBeenCalledWith(
      'npm --version',
      expect.objectContaining({ cwd: testDir })
    )
    logSpy.mockRestore()
  })
})

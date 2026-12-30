import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, posix, relative } from 'node:path'
import semver from 'semver'
import { LabApp } from './app.mts'
import { type Change, checkAnnounced, checkOutside, type Finding } from './checks.mts'
import { type DependencyType, isUnordered, offeredOf, Random, targets } from './presets.mts'
import type { LabPackage } from './registry.mts'
import { saveScreenshot } from './screenshot.mts'
import { within } from './terminal.mts'

// Upgrades made-up repositories with the built CLI and compares every file, byte for byte, with
// what docs/guide says has to come out. The right answer is worked out here with semver: nothing
// from src/ is used, so a mistake there can't hide itself.

const MANAGERS = {
  npm: { lock: 'package-lock.json', install: 'npm install' },
  pnpm: { lock: 'pnpm-lock.yaml', install: 'pnpm install --no-frozen-lockfile' },
  yarn: { lock: 'yarn.lock', install: 'yarn install --no-immutable' },
  bun: { lock: 'bun.lock', install: 'bun install' },
}
type Manager = keyof typeof MANAGERS

export interface Declaration {
  type: DependencyType
  name: string
  spec: string
}

export interface Manifest {
  /** Its directory: '' is the root, `packages/*` are workspace members. */
  dir: string
  declares: Declaration[]
  /** A project of its own, with this package manager's lockfile next to it. */
  own?: Manager
  /** What the package is called and its version, when others may depend on it. */
  is?: { name: string; version: string }
  /** Lies outside the repository. A symlink inside leads to it. */
  linked?: true
  /** The way the text is laid out. */
  layout?: 'tabs' | 'crlf' | 'bom' | 'one-line' | 'no-final-newline'
  /** The same names and versions again in places that are not dependencies. */
  decoys?: true
}

export interface Catalog {
  catalog: string
  name: string
  spec: string
  quote?: '"' | "'"
}

/** One repository and one way to upgrade it. Plain data: a failing one is saved with its issue. */
export interface UpgradeCase {
  manager: Manager
  manifests: Manifest[]
  catalogs: Catalog[]
  /** Package to version to its age in days. */
  packages: Record<string, Record<string, number>>
  target: 'minor' | 'patch' | 'latest'
  /** In the picker `m` stands for minor and `l` for latest. */
  how: 'apply' | 'json' | 'picker'
  /** The directory inup is started in, when it is not the root. */
  from?: string
  saveExact?: true
  cooldownDays?: number
  ignore?: string[]
  ignoreMajor?: string[]
  /** Packages named on the command line. */
  only?: string[]
  /** Keys of pnpm's patchedDependencies. */
  patches?: string[]
  /** They stand in the `pnpm` field of package.json, which pnpm 11 and newer ignore. */
  patchesInManifest?: true
  /** The `packageManager` field of the root, as in `pnpm@12.21.0`. */
  packageManager?: string
  /** Where the registry's `latest` tag is, for packages that have it below their newest version. */
  latest?: Record<string, string>
  /** The versions of a package that its author took back. */
  deprecated?: Record<string, string[]>
  /** Packages whose upgrade makes the `verify` command fail. */
  breaks?: string[]
  installFails?: true
}

const SECTIONS: DependencyType[] = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]
const isMember = ({ dir }: Manifest) => dir.startsWith('packages/')
const hasWorkspace = (one: UpgradeCase) => one.manifests.some(isMember) || one.catalogs.length > 0

/**
 * npm, Yarn and Bun link a member whose version fits, so the registry has no say. pnpm has to be
 * told to, which the lab never does.
 */
const isLocal = (one: UpgradeCase, manifest: Manifest, { name, spec }: Declaration) =>
  !manifest.own &&
  one.manager !== 'pnpm' &&
  one.manifests.some(
    (other) =>
      isMember(other) && other.is?.name === name && semver.satisfies(other.is.version, spec)
  )
const pathOf = ({ dir }: Manifest) => posix.join(dir, 'package.json')
const catalogOf = (spec: string) => (spec === 'catalog:' ? 'default' : spec.slice(8))
const matches = (name: string, patterns: string[] = []) =>
  patterns.some((one) => (one.endsWith('/*') ? name.startsWith(one.slice(0, -1)) : name === one))

/** Days a version has to be out before the package manager takes it, when nobody set anything. */
function builtInCooldown({ packageManager }: UpgradeCase): number {
  const [, name, version] = /^(\w+)@(.+)$/.exec(packageManager ?? '') ?? []
  const since: Record<string, string> = { pnpm: '11.0.0', yarn: '4.15.0' }
  return since[name] && semver.gte(version, since[name]) ? 1 : 0
}

/** Whether the patches stand where this version of pnpm doesn't look. */
const patchesIgnored = ({ patchesInManifest, packageManager }: UpgradeCase) =>
  patchesInManifest === true && /^pnpm@(1[1-9]|[2-9]\d)\./.test(packageManager ?? '')

/** Whether pnpm has a patch for exactly this version, and would refuse to install without it. */
const patched = (one: UpgradeCase, name: string, version: string) =>
  one.manager === 'pnpm' && !patchesIgnored(one) && one.patches?.includes(`${name}@${version}`)

/** The package as the registry has it. */
const packageOf = (one: UpgradeCase, name: string): LabPackage => ({
  name,
  releases: Object.entries(one.packages[name] ?? {}).map(([version, ageDays]) => ({
    ...{ version, ageDays },
    ...(one.deprecated?.[name]?.includes(version) && { deprecated: 'Taken back.' }),
  })),
  ...(one.latest?.[name] && { tags: { latest: one.latest[name] } }),
})

/** What `spec` becomes, or null when it has to stay. The rules are those of docs/guide/ci.md. */
export function upgradeOf(one: UpgradeCase, name: string, spec: string): string | null {
  const [, operator = '', installed] = /^((?:\^|~|>=|=)?v?)(\d.*)$/.exec(spec) ?? []
  // Ranges of another shape, tags, paths and protocols are left as written.
  if (!semver.valid(installed)) return null
  if (matches(name, one.ignore) || (one.only && !matches(name, one.only))) return null
  // The author says which versions are meant for everybody, however long they have been out.
  let versions = offeredOf(packageOf(one, name), installed)
    .filter(({ ageDays = 0 }) => ageDays >= (one.cooldownDays ?? builtInCooldown(one)))
    .map(({ version }) => version)
  // What a caret would not allow is a major update, below 1.0.0 too.
  const breaks = (version: string) =>
    semver.gt(version, installed) &&
    !semver.satisfies(version, `^${installed}`, { includePrerelease: true })
  if (matches(name, one.ignoreMajor)) versions = versions.filter((version) => !breaks(version))
  if (one.target === 'patch') {
    const line = (version: string) => `${semver.major(version)}.${semver.minor(version)}`
    versions = versions.filter((version) => line(version) === line(installed))
  }
  const { range, latest } = targets(operator.replace('v', '') + installed, versions)
  const to = one.target === 'latest' ? (latest ?? range) : range
  if (!to) return null
  if (patched(one, name, installed)) return null
  return one.saveExact ? to : operator + to
}

/** Everything the run has to write. */
export function changesOf(one: UpgradeCase): Change[] {
  const scanned = one.manifests.filter(
    (manifest) => !manifest.linked && (!one.from || manifest.dir === one.from)
  )
  const changes: Change[] = []
  const add = (change: Omit<Change, 'to'>) => {
    // The patches of a workspace are for its members.
    const isMemberFile = !change.file.includes('/') || change.file.startsWith('packages/')
    const patches = isMemberFile ? one.patches : undefined
    const to = upgradeOf({ ...one, patches }, change.name, change.from)
    if (to !== null && !one.breaks?.includes(change.name)) changes.push({ ...change, to })
  }
  for (const manifest of scanned) {
    for (const declaration of manifest.declares) {
      const { type, name, spec } = declaration
      if (isLocal(one, manifest, declaration)) continue
      // A peer range says what the package supports. Raising it is a person's decision.
      if (type !== 'peerDependencies') add({ file: pathOf(manifest), type, name, from: spec })
    }
  }
  for (const { catalog, name, spec } of one.catalogs) {
    const used = scanned.some((manifest) =>
      manifest.declares.some(
        (use) =>
          use.name === name &&
          use.type !== 'peerDependencies' &&
          use.spec.startsWith('catalog:') &&
          catalogOf(use.spec) === catalog
      )
    )
    if (used) add({ file: 'pnpm-workspace.yaml', type: 'catalog', catalog, name, from: spec })
  }
  return changes
}

const patchesOf = ({ patches = [] }: UpgradeCase) =>
  Object.fromEntries(patches.map((key) => [key, 'patches/one.patch']))

/** The text of every file, with `changes` made. */
export function render(one: UpgradeCase, changes: Change[] = []): Record<string, string> {
  const files: Record<string, string> = {}
  const now = (place: Omit<Change, 'to'>) =>
    changes.find(
      (change) =>
        change.file === place.file &&
        change.type === place.type &&
        change.catalog === place.catalog &&
        change.name === place.name &&
        change.from === place.from
    )?.to ?? place.from
  const workspace = hasWorkspace(one)

  for (const manifest of one.manifests) {
    const file = pathOf(manifest)
    const was = Object.fromEntries(manifest.declares.map(({ name, spec }) => [name, spec]))
    const body: Record<string, unknown> = {
      name: manifest.is?.name ?? (manifest.dir.replaceAll('/', '-') || 'root'),
      version: manifest.is?.version ?? '1.0.0',
      ...(manifest.dir === '' && one.packageManager && { packageManager: one.packageManager }),
      ...(manifest.dir === '' &&
        workspace &&
        one.manager !== 'pnpm' && { workspaces: ['packages/*'] }),
      ...(manifest.decoys && {
        scripts: { show: `echo ${JSON.stringify(was)}` },
        config: { dependencies: was },
      }),
    }
    for (const type of SECTIONS) {
      const declared = manifest.declares.filter((declaration) => declaration.type === type)
      if (declared.length === 0) continue
      body[type] = Object.fromEntries(
        declared.map(({ name, spec }) => [name, now({ file, type, name, from: spec })])
      )
    }
    const pnpm: Record<string, unknown> = {}
    if (manifest.decoys) {
      const every = (key: (name: string) => string) =>
        Object.fromEntries(Object.entries(was).map(([name, spec]) => [key(name), spec]))
      // Overrides that are about another place than the dependency itself.
      const elsewhere = {
        ...every((name) => `parent>${name}`),
        ...every((name) => `${name}@^90`),
        ...every((name) => `${name}@>=90.0.0 <90.1.2`),
        removed: '-',
        replaced: 'npm:other@1',
      }
      body['//'] = `why: ${JSON.stringify(was)}`
      body.bundleDependencies = Object.keys(was)
      body.dependenciesMeta = was
      body.peerDependenciesMeta = Object.fromEntries(
        Object.keys(was).map((name) => [name, { optional: true }])
      )
      body.overrides = {
        ...elsewhere,
        ...Object.fromEntries(Object.keys(was).map((name) => [name, `$${name}`])),
        parent: { '.': '1.0.0', ...was },
      }
      body.resolutions = { ...every((name) => `a/${name}`), ...every((name) => `**/a/**/${name}`) }
      pnpm.overrides = elsewhere
      pnpm.packageExtensions = { other: { dependencies: was, devDependencies: was } }
    }
    if (manifest.dir === '' && one.patchesInManifest) pnpm.patchedDependencies = patchesOf(one)
    if (Object.keys(pnpm).length > 0) body.pnpm = pnpm
    const { layout } = manifest
    const indent = layout === 'tabs' ? '\t' : layout === 'one-line' ? undefined : 2
    let text = JSON.stringify(body, null, indent)
    if (layout !== 'no-final-newline') text += '\n'
    if (layout === 'crlf') text = text.replaceAll('\n', '\r\n')
    if (layout === 'bom') text = `\ufeff${text}`
    files[file] = text
    if (manifest.own) files[posix.join(manifest.dir, MANAGERS[manifest.own].lock)] = 'lockfile\n'
  }
  files[MANAGERS[one.manager].lock] = 'lockfile\n'

  if (workspace && one.manager === 'pnpm') {
    const lines = ['# Where the packages are', 'packages:', '  - packages/*', '']
    // The default one first: the named ones have to stay together under `catalogs:`.
    const names = new Set(one.catalogs.map((entry) => entry.catalog))
    const isNamed = (catalog: string) => Number(catalog !== 'default')
    for (const catalog of [...names].sort((a, b) => isNamed(a) - isNamed(b))) {
      const [head, indent] =
        catalog === 'default' ? ['catalog:', '  '] : [`  ${catalog}: # shared`, '    ']
      if (catalog !== 'default' && !lines.includes('catalogs:')) lines.push('catalogs:')
      lines.push(head)
      for (const { name, spec, quote = '' } of one.catalogs.filter(
        (entry) => entry.catalog === catalog
      )) {
        const mark = quote || (spec.startsWith('>') ? "'" : '')
        const place = { file: 'pnpm-workspace.yaml', type: 'catalog', catalog } as const
        const version = now({ ...place, name, from: spec })
        lines.push(`${indent}"${name}": ${mark}${version}${mark} # ${spec} for now`)
      }
    }
    if (one.patches && !one.patchesInManifest) {
      lines.push('patchedDependencies:')
      for (const [key, file] of Object.entries(patchesOf(one))) lines.push(`  "${key}": ${file}`)
    }
    if (one.manifests[0].decoys && one.catalogs.length > 0) {
      lines.push('overrides:')
      for (const { catalog, name, spec } of one.catalogs) {
        if (catalog === 'default') lines.push(`  "${name}": "catalog:"`)
        lines.push(`  "${catalog}>${name}": "${spec}"`)
      }
    }
    files['pnpm-workspace.yaml'] = `${lines.join('\n')}\n`
  }

  const config = {
    ...(one.ignore && { ignore: one.ignore }),
    ...(one.ignoreMajor && { ignoreMajor: one.ignoreMajor }),
    ...(one.cooldownDays && { minimumReleaseAge: one.cooldownDays * 24 * 60 }),
  }
  if (Object.keys(config).length > 0) files['inup.config.json'] = `${JSON.stringify(config)}\n`
  return files
}

/** A program that fails while an upgrade of one of `one.breaks` is in the files. */
function verifier(one: UpgradeCase, directory: string): string {
  const bad = changesOf({ ...one, breaks: [] })
    .filter((change) => one.breaks?.includes(change.name))
    .map(({ file, name, to }) => [
      join(directory, file),
      `"${name.replace('/', '\\/')}":\\s*["']?${to.replace(/[\^.]/g, '\\$&')}["'\\s]`,
    ])
  return `const { readFileSync } = require('node:fs')
for (const [file, text] of ${JSON.stringify(bad)})
  if (new RegExp(text).test(readFileSync(file, 'utf8'))) process.exit(1)`
}

/** Every file below a directory, by path. Symlinks are not followed. */
function filesIn(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [relative(directory, path), readFileSync(path, 'utf8')])
  )
}

/** Whether it lies in a workspace that doesn't list it, and was never installed. */
const isTemplate = (one: UpgradeCase, manifest: Manifest) =>
  hasWorkspace(one) && manifest.dir !== '' && !isMember(manifest) && !manifest.own

/** Where installs have to run, and with what. The rules are those of docs/guide/ci.md. */
export function installsOf(one: UpgradeCase, changes: Change[] = changesOf(one)): string[] {
  const changed = new Set(changes.map((change) => change.file))
  const installs = one.manifests.flatMap((manifest) => {
    const { dir, own = one.manager } = manifest
    if (!changed.has(pathOf(manifest)) || isTemplate(one, manifest)) return []
    // Members share the root's lockfile. Anything else is a project of its own.
    if (dir === '' || isMember(manifest)) return `${MANAGERS[one.manager].install} in .`
    // pnpm 9 and 10 take the workspace around such a project for it.
    const isInPnpm = own === 'pnpm' && one.manager === 'pnpm' && hasWorkspace(one)
    return `${MANAGERS[own].install}${isInPnpm ? ' --ignore-workspace' : ''} in ${dir}`
  })
  if (changed.has('pnpm-workspace.yaml')) installs.push(`${MANAGERS.pnpm.install} in .`)
  return [...new Set(installs)].sort()
}

/** What differs between the files as they are and as they have to be. */
function compare(
  one: UpgradeCase,
  is: Record<string, string>,
  changes: Change[],
  before: Record<string, string>
): Finding[] {
  const right = { ...before, ...render(one, changes) }
  const findings: Finding[] = []
  for (const file of new Set([...Object.keys(right), ...Object.keys(is)])) {
    if (is[file] === right[file]) continue
    if (is[file] === undefined || right[file] === undefined) {
      const detail = `${file} ${right[file] === undefined ? 'was left behind' : 'is gone'}`
      findings.push({ check: 'other-file', detail })
      continue
    }
    const [now, expected, was] = [is, right, before].map((files) => files[file].split(/\n/))
    if (now.length !== expected.length) {
      findings.push({ check: 'wrong-layout', detail: `${file} was laid out again` })
      continue
    }
    for (const [index, line] of expected.entries()) {
      if (now[index] === line) continue
      const quote = (text: string) => JSON.stringify(text.trim().slice(0, 200))
      const check =
        now[index] === was[index]
          ? 'not-upgraded'
          : line === was[index]
            ? 'should-have-stayed'
            : 'wrong-version'
      findings.push({
        check,
        detail: `${file}, line ${index + 1}: ${quote(now[index])}, expected ${quote(line)}`,
      })
    }
  }
  return findings
}

/** Declared ranges inup does not handle that newer versions are outside of. */
export function outdatedButSkipped(one: UpgradeCase): string[] {
  return one.manifests.flatMap((manifest) =>
    manifest.declares
      .filter((declaration) => {
        const { name, spec, type } = declaration
        if (manifest.linked || type === 'peerDependencies') return false
        if (isLocal(one, manifest, declaration)) return false
        if (matches(name, one.ignore) || (one.only && !matches(name, one.only))) return false
        const known = Object.keys(one.packages[name] ?? {})
        if (spec.startsWith('catalog:')) {
          return !one.catalogs.some(
            (entry) => entry.name === name && entry.catalog === catalogOf(spec)
          )
        }
        const simple = /^(\^|~|>=|=)?v?\d+\.\d+\.\d+\S*$/.test(spec)
        return !simple && semver.validRange(spec) && known.some((v) => semver.gtr(v, spec))
      })
      .map(({ name, spec }) => `${name}@${spec}`)
  )
}

/**
 * Runs the upgrade and returns everything that is not as it has to be. With `picture`, a scripted
 * run also happens in a terminal, and a picture of that goes there.
 */
export async function runUpgrade(
  one: UpgradeCase,
  cli?: string,
  picture?: string
): Promise<Finding[]> {
  const files = render(one)
  const inside = Object.fromEntries(Object.entries(files).filter(([path]) => !isOutside(one, path)))
  const packages = Object.keys(one.packages).map((name) => packageOf(one, name))
  const app = await LabApp.prepare(
    { preset: 'upgrade', from: one.from, installExit: one.installFails ? 1 : 0, cli },
    { files: inside, packages, rows: [] }
  )
  try {
    const findings = await within(120_000, upgradeWith(app, one, files, picture))
    return [...findings, ...checkOutside(app)]
  } catch (error) {
    return [{ check: 'stuck', detail: (error as Error).message }]
  } finally {
    await app.close()
  }
}

async function upgradeWith(
  app: LabApp,
  one: UpgradeCase,
  files: Record<string, string>,
  picture?: string
): Promise<Finding[]> {
  const outside = join(dirname(app.directory), 'linked')
  for (const { dir, linked } of one.manifests) {
    if (!linked) continue
    mkdirSync(join(outside, dir), { recursive: true })
    writeFileSync(join(outside, dir, 'package.json'), files[posix.join(dir, 'package.json')])
    symlinkSync(join(outside, dir), join(app.directory, dir))
  }
  const all = () => ({
    ...filesIn(app.directory),
    ...(existsSync(outside) && filesIn(outside)),
  })
  const before = all()
  const changes = changesOf(one)

  const flags = [...(one.only ?? [])]
  if (one.saveExact) flags.push('--save-exact')
  if (one.breaks) {
    const script = join(dirname(app.directory), 'verify.cjs')
    writeFileSync(script, verifier(one, app.directory))
    flags.push('--verify', `node ${JSON.stringify(script)}`)
  }
  const command = ['--apply', '--target', one.target, ...flags]
  if (one.how === 'json') command.push('--json')

  const findings: Finding[] = []
  const expect = (holds: boolean, check: string, detail: string) => {
    if (!holds) findings.push({ check, detail })
  }
  let output = ''
  let report = ''
  let exitCode: number | null
  if (one.how === 'picker' || picture) {
    if (one.how === 'picker') exitCode = await pick(app, one, flags)
    else ({ exitCode } = await app.start(command).ended())
    output = app.terminal.transcript()
    if (picture) saveScreenshot(app.terminal, picture)
  } else {
    const result = await app.headless(command)
    output = `${result.stdout}\n${result.stderr}`
    exitCode = result.exitCode
    report = result.stdout
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: that is what a color is
  output = output.replace(/\x1b\[[\d;]*m/g, '')

  const fails = one.installFails && changes.length > 0
  expect(
    exitCode === (fails ? 2 : 0) || (one.how === 'picker' && fails === true),
    'exit',
    `ended with ${exitCode}: ${output.trim().split('\n').slice(-3).join(' / ')}`
  )
  findings.push(...compare(one, all(), changes, before))
  // With the wrong files, what it says about them has to differ too.
  if (findings.length === 0 && !one.installFails) {
    if (one.how === 'json') findings.push(...compareReport(report, app.directory, one, changes))
    const confirmed = one.how === 'picker' && changes.length > 0
    // `verify` upgrades, installs and says so several times.
    if (!one.breaks) findings.push(...checkAnnounced(output, changes, confirmed))
  }

  const elsewhere = app.registry.requests
    .map(({ path }) => /^\/__host\/registry\.npmjs\.org\/(.+)/.exec(path)?.[1])
    .filter((path) => path && !path.startsWith('inup/'))
  expect(
    elsewhere.length === 0,
    'wrong-registry',
    `asked registry.npmjs.org about ${elsewhere.join(', ')}, the .npmrc names another registry`
  )

  const installs = app
    .installs()
    .map(({ command: ran, directory }) => `${ran} in ${relative(app.directory, directory) || '.'}`)
  const right = installsOf(one, changes)
  // To find out which upgrade fails, `verify` installs many times.
  const ran = one.breaks ? [...new Set(installs)].sort() : installs.sort()
  const enough = one.breaks
    ? right.every((install) => ran.includes(install))
    : `${ran}` === `${right}`
  expect(enough, 'install', `ran [${ran.join(', ')}], expected [${right.join(', ')}]`)

  if (/up to date/i.test(output)) {
    for (const skipped of outdatedButSkipped(one)) {
      expect(
        output.includes(skipped.split('@').slice(0, -1).join('@')),
        'silent-skip',
        `says everything is up to date and nothing about ${skipped}, which it did not check`
      )
    }
  }

  if (findings.length === 0 && repeatable(one) && !picture) {
    const written = all()
    await app.headless(command)
    const again = all()
    const moved = Object.keys(again).filter((file) => again[file] !== written[file])
    expect(moved.length === 0, 'second-run', `the same command again changes ${moved.join(', ')}`)
  }
  return findings
}

/** Whether a second run has to leave everything alone. */
export function repeatable(one: UpgradeCase): boolean {
  if (one.how === 'picker' || one.breaks) return false
  // --save-exact turns ~1.2.3 into a pin, and the guide lets a pin move within its major.
  const declared = [...one.manifests.flatMap(({ declares }) => declares), ...one.catalogs]
  return !(one.saveExact && declared.some(({ spec }) => spec.startsWith('~')))
}

const isOutside = (one: UpgradeCase, path: string) =>
  one.manifests.some((manifest) => manifest.linked && pathOf(manifest) === path)

/** --json has to say what was written and what of that was not installed, no more and no less. */
function compareReport(
  stdout: string,
  directory: string,
  one: UpgradeCase,
  changes: Change[]
): Finding[] {
  let report: {
    outdated: Record<string, string>[]
    summary: { applied: number }
    notInstalled?: { packageJsonPath: string }[]
  }
  try {
    report = JSON.parse(stdout)
  } catch {
    return [{ check: 'report', detail: `stdout is not JSON: ${stdout.slice(0, 200)}` }]
  }
  const key = (file: string, name: string, from: string, to: string) =>
    `${name} ${from} to ${to} in ${file}`
  const said = report.outdated
    .filter((entry) => entry.applied)
    .map((entry) =>
      key(relative(directory, entry.packageJsonPath), entry.name, entry.current, entry.applied)
    )
  const right = changes.map(({ file, name, from, to }) => key(file, name, from, to))
  const findings: Finding[] = [
    ...said.filter((one) => !right.includes(one)).map((one) => `says it applied ${one}`),
    ...right.filter((one) => !said.includes(one)).map((one) => `does not say it applied ${one}`),
  ].map((detail) => ({ check: 'report', detail }))
  if (report.summary.applied !== said.length) {
    const detail = `summary.applied is ${report.summary.applied}, ${said.length} entries are marked`
    findings.push({ check: 'report', detail })
  }
  const templates = one.manifests.filter((manifest) => isTemplate(one, manifest)).map(pathOf)
  const left = templates.filter((file) => changes.some((change) => change.file === file))
  const named = report.notInstalled?.map((entry) => relative(directory, entry.packageJsonPath))
  if (`${named}` !== `${left}`) {
    const detail = `notInstalled is [${named}], expected [${left}]`
    findings.push({ check: 'report', detail })
  }
  return findings
}

/** Does it in the picker: select with one key, Enter, Y. */
async function pick(app: LabApp, one: UpgradeCase, flags: string[]): Promise<number | null> {
  const terminal = app.start(flags)
  // With nothing to offer the picker ends by itself.
  await app.loaded().catch((error) => {
    if (!terminal.exit) throw error
  })
  if (!terminal.exit) await terminal.press(one.target === 'latest' ? 'l' : 'm')
  if (!terminal.exit && !app.picker().selected) terminal.send('q')
  else if (!terminal.exit) {
    await terminal.press('enter')
    await terminal.waitFor(() => app.picker().view === 'confirm', 'the confirmation')
    terminal.send('y')
  }
  return (await terminal.ended()).exitCode
}

const OPERATORS = ['^', '^', '^', '~', '', '>=', '=', '^v'] as const
/** Declared versions inup leaves alone, for an installed 1.2.3. */
const OTHER_SPECS = [
  '1.x',
  '^1.2',
  '1',
  '*',
  '>=1.2.3 <2',
  '1.2.3 || 2.0.0',
  '1.0.0 - 1.9.0',
  'latest',
  'workspace:^',
  'npm:other@^1.2.3',
  'file:../other',
  'github:lab/other#v1.2.3',
]

/** The same seed gives the same repository and the same way to upgrade it. */
export function randomUpgrade(seed: number): UpgradeCase {
  const random = new Random(seed)
  const manager = random.pick(['npm', 'pnpm', 'pnpm', 'yarn', 'bun'] as const)
  const manifests: Manifest[] = [{ dir: '', declares: [] }]
  const members = random.chance(0.6) ? random.int(1, 3) : 0
  for (let index = 0; index < members; index++) {
    manifests.push({ dir: `packages/member-${index}`, declares: [] })
  }
  if (random.chance(0.25)) {
    const own = random.chance(0.6) ? manager : random.pick(['npm', 'pnpm', 'yarn', 'bun'] as const)
    manifests.push({ dir: 'examples/demo', declares: [], own })
  }
  if (random.chance(0.1)) manifests.push({ dir: 'linked', declares: [], linked: true })
  for (const manifest of manifests) {
    if (random.chance(0.3)) {
      const layouts = ['tabs', 'crlf', 'bom', 'one-line', 'no-final-newline'] as const
      manifest.layout = random.pick(layouts)
    }
    if (random.chance(0.2)) manifest.decoys = true
  }

  const one: UpgradeCase = {
    manager,
    manifests,
    catalogs: [],
    packages: {},
    target: random.pick(['minor', 'minor', 'patch', 'latest', 'latest'] as const),
    how: random.pick(['apply', 'apply', 'json', 'picker'] as const),
  }
  if (one.how === 'picker' && one.target === 'patch') one.target = 'minor'
  if (random.chance(0.15)) one.cooldownDays = 7

  const names: string[] = []
  const count = random.int(1, 10)
  for (let index = 0; index < count; index++) {
    const name = `${random.chance(0.3) ? '@acme/' : ''}pkg-${index}`
    names.push(name)
    const major = random.pick([0, 0, 1, 1, 2, 5])
    const minor = major === 0 && random.chance(0.3) ? 0 : random.int(1, 9)
    const patch = random.int(1, 9)
    const installed = `${major}.${minor}.${patch}${random.chance(0.08) ? '-beta.1' : ''}`
    const age = () => (one.cooldownDays && random.chance(0.3) ? random.int(0, 6) : 400)
    const versions: Record<string, number> = { [installed]: 400 }
    if (installed.includes('-')) versions[`${major}.${minor}.${patch}-beta.12`] = age()
    if (random.chance(0.6)) versions[`${major}.${minor}.${patch + random.int(1, 20)}`] = age()
    if (random.chance(0.6)) versions[`${major}.${minor + random.int(1, 9)}.0`] = age()
    if (random.chance(0.6)) versions[`${major + random.int(1, 3)}.0.0`] = age()
    if (random.chance(0.2)) versions[`${major + 4}.0.0-rc.1`] = age()
    one.packages[name] = versions

    const type = () =>
      random.pick([
        ...['dependencies', 'dependencies', 'devDependencies', 'devDependencies'],
        ...['peerDependencies', 'optionalDependencies'],
      ] as DependencyType[])
    const catalog =
      manager === 'pnpm' && members > 0 && random.chance(0.35)
        ? random.pick(['default', 'default', 'legacy'])
        : null
    const operator = random.pick(OPERATORS)
    let spec = operator + installed
    if (catalog) {
      const quote = random.pick([undefined, '"', "'"] as const)
      one.catalogs.push({ catalog, name, spec, ...(quote && { quote }) })
      spec = catalog === 'default' ? 'catalog:' : `catalog:${catalog}`
      if (random.chance(0.04)) one.catalogs.pop()
    } else if (random.chance(0.1)) {
      one.packages[name] = { '1.2.3': 400, '1.9.0': 400, '3.0.0': 400 }
      spec = random.pick(OTHER_SPECS)
    }
    const places = random.int(1, 3)
    for (let place = 0; place < places; place++) {
      const manifest = random.pick(manifests)
      // A project of its own does not see the catalogs of the repository around it.
      if (catalog && (manifest.own || manifest.linked)) continue
      const declared: Declaration = { type: type(), name, spec }
      const known = manifest.declares.some(
        (other) => other.name === name && other.type === declared.type
      )
      if (!known) manifest.declares.push(declared)
    }
  }

  const some = () => [random.chance(0.3) ? '@acme/*' : random.pick(names)]
  if (random.chance(0.12)) one.ignore = some()
  if (random.chance(0.15)) one.ignoreMajor = some()
  if (random.chance(0.1)) one.only = some()
  if (random.chance(0.12)) one.saveExact = true
  if (members > 0 && random.chance(0.12)) one.from = 'packages/member-0'
  if (manager === 'pnpm' && members > 0 && random.chance(0.2)) {
    const name = random.pick(names)
    const installed = Object.keys(one.packages[name])[0]
    one.patches = [random.chance(0.8) ? `${name}@${installed}` : name]
  }
  if (random.chance(0.12)) one.breaks = [random.pick(names)]
  else if (random.chance(0.08)) one.installFails = true
  // Last, so that every seed still has the repository that somebody found something with.
  if (random.chance(0.15)) {
    const name = random.pick(names)
    const spec = `^${Object.keys(one.packages[name])[0]}`
    manifests.push({ dir: 'templates/app', declares: [{ type: 'dependencies', name, spec }] })
  }
  addRarities(one, names, random)
  return one
}

const VERSIONS_OF = {
  npm: ['npm@11.6.0'],
  pnpm: ['pnpm@10.20.0', 'pnpm@12.21.0'],
  yarn: ['yarn@4.12.0', 'yarn@4.19.0'],
  bun: ['bun@1.3.0'],
}

/** Puts into a finished repository what few have. */
function addRarities(one: UpgradeCase, names: string[], random: Random): void {
  const stable = (name: string) =>
    Object.keys(one.packages[name]).filter((version) => !semver.prerelease(version))
  const inside = one.manifests.filter(({ own, linked }) => !own && !linked)
  const members = one.manifests.filter(isMember)
  const declare = (manifest: Manifest, declaration: Declaration) => {
    const taken = manifest.declares.some(
      ({ name, type }) => name === declaration.name && type === declaration.type
    )
    if (!taken) manifest.declares.push(declaration)
    return !taken
  }
  const name = random.pick(names)
  const type = random.pick(['dependencies', 'devDependencies'] as const)
  // A prerelease only when it is the version in use.
  const anyOf = (of: string) => random.pick([...stable(of), Object.keys(one.packages[of])[0]])
  const version = anyOf(name)

  // The same package again, with another operator or another version.
  if (random.chance(0.2)) {
    declare(random.pick(inside), { type, name, spec: random.pick(OPERATORS) + version })
  }
  if (random.chance(0.08)) {
    const spec = `npm:${name}@^${version}`
    declare(random.pick(inside), { type, name: `${name}-before`, spec })
  }
  if (one.catalogs.length > 0 && random.chance(0.3)) {
    const [{ name: shared }] = one.catalogs
    const spec = `^${anyOf(shared)}`
    if (declare(random.pick(members), { type, name: shared, spec: 'catalog:other' })) {
      one.catalogs.push({ catalog: 'other', name: shared, spec })
    }
  }
  if (one.catalogs.length > 0 && random.chance(0.15)) {
    one.packages['local-lib'] = { '1.0.0': 400, '2.0.0': 400 }
    one.catalogs.push({ catalog: 'default', name: 'local-lib', spec: 'link:../lib' })
    declare(random.pick(members), { type, name: 'local-lib', spec: 'catalog:' })
  }
  if (random.chance(0.1) && stable(name).length > 1) {
    one.latest = { [name]: random.pick(stable(name)) }
  }
  if (random.chance(0.2)) {
    one.packageManager = random.pick(VERSIONS_OF[one.manager])
    if (builtInCooldown(one) > 0 && !one.cooldownDays) {
      const newest = Object.keys(one.packages[name]).slice(1).pop()
      if (newest) one.packages[name][newest] = 0
    }
    if (one.patches && random.chance(0.5)) one.patchesInManifest = true
  }
  if (members.length > 0 && one.manager !== 'pnpm' && random.chance(0.06)) {
    const [installed] = Object.keys(one.packages[name])
    const local = members.find(({ declares }) => declares.every((use) => use.name !== name))
    if (local) local.is = { name, version: installed }
  }
  // Not in a file on one line: there a wrong version can't be told from another one.
  const readable = inside.filter(({ layout }) => layout !== 'one-line')
  if (readable.length > 0 && random.chance(0.04)) {
    one.packages['pkg-build'] = {
      '3.0.0-canary-1620f7b9-20261111': 400,
      '3.0.0-canary-2363bc2b-20261105': 400,
      '2.9.0': 400,
    }
    declare(random.pick(readable), {
      type,
      name: 'pkg-build',
      spec: '3.0.0-canary-1620f7b9-20261111',
    })
  }
  if (random.chance(0.1)) {
    const taken = Object.keys(one.packages[name]).filter(() => random.chance(0.5))
    if (taken.length > 0) one.deprecated = { [name]: taken }
  }
}

/** Gives a package the plainest versions with the same updates: 1.0.0, 1.0.1, 1.1.0 and 2.0.0. */
function renumber(one: UpgradeCase, name: string): void {
  const versions = Object.entries(one.packages[name])
  const [[installed]] = versions
  const plain = (version: string) => {
    if (version === installed) return '1.0.0'
    if (semver.major(version) !== semver.major(installed)) return '2.0.0'
    return semver.minor(version) !== semver.minor(installed) ? '1.1.0' : '1.0.1'
  }
  one.packages[name] = Object.fromEntries(versions.map(([key, age]) => [plain(key), age]))
  const uses = [...one.manifests.flatMap(({ declares }) => declares), ...one.catalogs]
  for (const use of uses) {
    if (use.name === name) use.spec = use.spec.replace(installed, '1.0.0')
  }
  one.patches = one.patches?.map((key) => key.replace(`${name}@${installed}`, `${name}@1.0.0`))
  if (!one.patches) delete one.patches
}

/** The case without anything it can do without: `fails` has to stay true. */
export async function shrinkCase(
  one: UpgradeCase,
  fails: (candidate: UpgradeCase) => Promise<boolean>
): Promise<UpgradeCase> {
  let best = one
  const attempt = async (change: (copy: UpgradeCase) => void) => {
    const copy = structuredClone(best)
    change(copy)
    for (const name of Object.keys(copy.packages)) {
      const used = copy.manifests.some(({ declares }) => declares.some((use) => use.name === name))
      if (!used) delete copy.packages[name]
    }
    copy.catalogs = copy.catalogs.filter(({ name }) => copy.packages[name])
    if (JSON.stringify(copy) === JSON.stringify(best)) return
    if (await fails(copy)) best = copy
  }
  for (let before = ''; before !== JSON.stringify(best); ) {
    before = JSON.stringify(best)
    for (const name of Object.keys(best.packages)) {
      await attempt((copy) => {
        for (const manifest of copy.manifests) {
          manifest.declares = manifest.declares.filter((declared) => declared.name !== name)
        }
      })
    }
    for (let index = best.manifests.length - 1; index > 0; index--) {
      await attempt((copy) => {
        const [gone] = copy.manifests.splice(index, 1)
        if (copy.from === gone.dir) delete copy.from
      })
    }
    // The plainest thing of its kind, so that whatever is left of the special has to be there.
    await attempt((copy) => {
      for (const manifest of copy.manifests) if (manifest.own === copy.manager) manifest.own = 'npm'
      copy.manager = 'npm'
      delete copy.packageManager
    })
    for (const [name, [installed]] of Object.entries(best.packages).map(
      ([key, versions]) => [key, Object.keys(versions)] as const
    )) {
      for (const spec of [`^${installed}`, installed, '1.x']) {
        await attempt((copy) => {
          const plain = (use: { name: string; spec: string }) => {
            if (use.name === name && !use.spec.startsWith('catalog:')) use.spec = spec
          }
          // Not from a plain one to a less plain one.
          const now = JSON.stringify([copy.manifests, copy.catalogs])
          if (spec !== `^${installed}` && now.includes(`"^${installed}"`)) return
          if (spec === '1.x' && now.includes(`"${installed}"`)) return
          for (const { declares } of copy.manifests) declares.forEach(plain)
          copy.catalogs.forEach(plain)
        })
      }
    }
    for (const name of Object.keys(best.packages)) {
      await attempt((copy) => renumber(copy, name))
    }
    for (const [at, manifest] of best.manifests.entries()) {
      await attempt((copy) => {
        if (copy.manifests[at].own) copy.manifests[at].own = copy.manager
      })
      await attempt((copy) => {
        for (const declared of copy.manifests[at].declares) declared.type = 'dependencies'
      })
      for (let index = manifest.declares.length - 1; index >= 0; index--) {
        await attempt((copy) => copy.manifests[at].declares.splice(index, 1))
      }
      await attempt((copy) => delete copy.manifests[at].layout)
      await attempt((copy) => delete copy.manifests[at].decoys)
    }
    const optional = [
      ...(['from', 'saveExact', 'cooldownDays', 'ignore', 'ignoreMajor', 'only'] as const),
      ...(['patches', 'patchesInManifest', 'packageManager', 'latest'] as const),
      ...(['deprecated', 'breaks', 'installFails'] as const),
    ]
    for (const key of optional) await attempt((copy) => delete copy[key])
    await attempt((copy) => {
      copy.how = 'apply'
    })
    await attempt((copy) => {
      copy.target = 'minor'
    })
    for (const [name, versions] of Object.entries(best.packages)) {
      for (const version of Object.keys(versions).slice(1)) {
        await attempt((copy) => delete copy.packages[name][version])
      }
    }
  }
  return best
}

/** What is special about a case. Two failures with the same traits are most likely one bug. */
export function traitsOf(one: UpgradeCase): string[] {
  const traits = new Set<string>()
  for (const manifest of one.manifests) {
    const { own, is, linked, layout, decoys, declares, dir } = manifest
    if (is) traits.add('local package')
    if (own) traits.add('project of its own')
    if (own && own !== one.manager) traits.add('another package manager')
    if (linked) traits.add('symlink')
    if (dir !== '' && !isMember(manifest) && !own && !linked) traits.add('template')
    if (layout) traits.add(layout)
    if (decoys) traits.add('decoys')
    if (dir.startsWith('packages/')) traits.add('workspace')
    if (declares.some(({ type }) => type === 'peerDependencies')) traits.add('peerDependencies')
    for (const { spec } of [...declares, ...one.catalogs]) {
      const plain = /^(\^|~|=|>=)?v?\d+\.\d+\.\d+\S*$/.exec(spec)
      if (spec.startsWith('catalog:')) traits.add('catalog')
      else if (!plain) traits.add('range left alone')
      else if (plain[1] !== '^') traits.add(plain[1] === '~' ? 'tilde' : 'pin')
      if (/^[^\d]*0\./.test(spec)) traits.add('below 1.0.0')
      if (/\d-/.test(spec)) traits.add('prerelease')
      if (/\d-/.test(spec) && isUnordered(spec)) traits.add('commit in the version')
    }
  }
  const uses = [...one.manifests.flatMap(({ declares }) => declares), ...one.catalogs]
  const versionOf = ({ spec }: { spec: string }) => /\d.*/.exec(spec)?.[0]
  const versions = new Set(uses.filter(versionOf).map((use) => `${use.name} ${versionOf(use)}`))
  const named = new Set(uses.filter(versionOf).map(({ name }) => name))
  if (versions.size > named.size) traits.add('two versions')
  const options = ['from', 'saveExact', 'cooldownDays', 'ignore', 'ignoreMajor', 'only'] as const
  for (const key of options) if (one[key]) traits.add(key)
  if (one.patches) traits.add(patchesIgnored(one) ? 'patches pnpm ignores' : 'patches')
  if (one.latest) traits.add('latest tag')
  if (one.deprecated) traits.add('deprecated')
  if (builtInCooldown(one) > 0) traits.add('built-in cooldown')
  if (one.breaks) traits.add('verify')
  if (one.installFails) traits.add('failing install')
  if (one.how !== 'apply') traits.add(one.how)
  if (one.target !== 'minor') traits.add(one.target)
  return [...traits].sort()
}

// A failure often breaks several rules at once. The first of these says the most about its cause.
const TELLING = [
  ...['stuck', 'left-the-machine', 'wrong-registry', 'should-have-stayed', 'wrong-version'],
  ...['not-upgraded', 'other-file', 'wrong-layout', 'install', 'silent-skip', 'second-run'],
  ...['exit', 'report', 'wrong-confirmation', 'wrong-message'],
]

/** The finding to look into first. */
export function mainFinding(findings: Finding[]): Finding {
  const rank = ({ check }: Finding) => (TELLING.indexOf(check) + 100) % 100
  return findings.toSorted((a, b) => rank(a) - rank(b))[0]
}

import semver from 'semver'
import type { Advisory, LabPackage, Release } from './registry.mts'

export type DependencyType =
  'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies'

/** A row the picker has to show. Worked out here from semver's rules, not with inup's code. */
export interface ExpectedRow {
  name: string
  spec: string
  type: DependencyType
  range: string | null
  latest: string | null
  /** The name of the pnpm catalog the version lives in. */
  catalog?: string
  /** Every file that has to change when the row is upgraded. */
  files: string[]
  /** Something newer is too young for the cooldown. Without targets the row is only shown by `c`. */
  held?: boolean
  /** The badges that say something about the package: `HIGH`, `DEPR`, … */
  marks: string[]
}

export interface Project {
  /** Path to text. */
  files: Record<string, string>
  packages: LabPackage[]
  /** In no particular order. */
  rows: ExpectedRow[]
  /** No `.npmrc` names the registry, so inup asks npm's, which the lab stands in for. */
  publicRegistry?: true
  /** Empty files that a build left behind. */
  output?: string[]
  /** A git repository with everything committed that it doesn't ignore. */
  git?: boolean
}

/** Repeatable random numbers (mulberry32). */
export class Random {
  private state: number

  constructor(seed: number) {
    this.state = seed >>> 0
  }

  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0
    let t = this.state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }

  /** A whole number from `low` to `high`, both included. */
  int(low: number, high: number): number {
    return low + Math.floor(this.next() * (high - low + 1))
  }

  chance(probability: number): boolean {
    return this.next() < probability
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]
  }
}

/**
 * Whether the hash of a commit is in the version, as in `19.3.0-canary-1620f7b9-20261111`. By
 * semver's rules such builds are in the order of their hashes, which says nothing about their age.
 */
export const isUnordered = (version: string) =>
  version
    .replace(/^[^-]*-/, '')
    .split(/[-.]/)
    .some((part) => /^(?=.*\d)(?=.*[a-f])[\da-f]{6,}$/.test(part))

/**
 * What the picker should offer for a declared version: the newest release the operator allows,
 * and the newest of all when that is newer still.
 */
export function targets(spec: string, versions: string[]): { range?: string; latest?: string } {
  const installed = spec.replace(/^(\^|~|>=|=)/, '')
  const parsed = semver.parse(installed)
  if (!parsed) throw new Error(`the lab only declares simple versions, not "${spec}"`)
  const channel = versions.filter(
    (version) =>
      semver.prerelease(version) === null ||
      (parsed.prerelease.length > 0 &&
        ![installed, version].some(isUnordered) &&
        semver.parse(version)?.compareMain(parsed) === 0)
  )
  // A pin allows nothing newer by itself; inup offers what a caret would.
  const line = spec.startsWith('~') ? spec : `^${installed}`
  const newer = channel.filter((version) => semver.gt(version, installed)).sort(semver.rcompare)
  const range = newer.find((version) => semver.satisfies(version, line))
  const latest = newer[0]
  return { range, latest: latest !== undefined && latest !== range ? latest : undefined }
}

/**
 * The releases that may be offered to somebody on `installed`, and the older ones: none above the
 * `latest` tag, unless they are above it themselves, and no deprecated one while the one in use or
 * another newer one isn't.
 */
export function offeredOf({ releases, tags }: LabPackage, installed: string): Release[] {
  const tag = tags?.latest
  const below = releases.filter(
    ({ version }) => !tag || semver.gt(installed, tag) || semver.lte(version, tag)
  )
  const fine = below.filter(
    ({ version, deprecated }) =>
      !deprecated &&
      (version === installed || (!semver.prerelease(version) && semver.gt(version, installed)))
  )
  return below.filter(
    ({ version, deprecated }) => !deprecated || !fine.some((one) => semver.lt(one.version, version))
  )
}

const SEVERITIES = { critical: 'CRIT', high: 'HIGH', moderate: 'MOD', low: 'LOW', info: 'INFO' }

/** The worst known vulnerability, and the first thing that is to say about the newest version. */
function marksOf(
  { advisories = [] }: LabPackage,
  releases: Release[],
  installed: string,
  type: DependencyType,
  held: boolean
): string[] {
  const found = advisories.filter(({ vulnerable }) => semver.satisfies(installed, vulnerable))
  const worst = Object.entries(SEVERITIES).find(([level]) =>
    found.some(({ severity }) => severity === level)
  )
  const sorted = releases.toSorted((a, b) => semver.rcompare(a.version, b.version))
  const newest = sorted.find(({ version }) => !semver.prerelease(version)) ?? sorted[0]
  const health = [
    newest.deprecated && 'DEPR',
    newest.engines && !semver.satisfies(process.version, newest.engines) && 'ENG',
    held && 'HELD',
  ].find(Boolean)
  // The guide: vulnerable peer and optional dependencies are only marked when the config says so.
  const audited = type === 'dependencies' || type === 'devDependencies'
  return [audited && worst?.[1], health].filter((mark) => typeof mark === 'string')
}

interface Declared {
  file: string
  type: DependencyType
  name: string
  spec: string
}

/** Builds the files and the expected rows from who declares what. */
class ProjectBuilder {
  readonly packages = new Map<string, LabPackage>()
  readonly manifests = new Map<string, Record<string, unknown>>()
  readonly extra: Record<string, string> = {}
  /** Versions younger than this are not offered. */
  cooldownDays = 0
  publicRegistry?: true
  private readonly declared: Declared[] = []
  private readonly catalogs = new Map<string, Map<string, string>>()

  add(pkg: LabPackage): void {
    this.packages.set(pkg.name, pkg)
  }

  manifest(file: string, fields: Record<string, unknown> = {}): void {
    this.manifests.set(file, { name: file.split('/').at(-2) ?? 'lab', version: '1.0.0', ...fields })
  }

  declare(file: string, type: DependencyType, name: string, spec: string): void {
    const manifest = this.manifests.get(file)
    if (!manifest) throw new Error(`no manifest ${file}`)
    manifest[type] = { ...(manifest[type] as object | undefined), [name]: spec }
    this.declared.push({ file, type, name, spec })
  }

  /** A version kept in pnpm-workspace.yaml. `from` are the manifests that refer to it. */
  catalog(catalog: string, name: string, spec: string, from: string[]): void {
    const entries = this.catalogs.get(catalog) ?? new Map<string, string>()
    this.catalogs.set(catalog, entries.set(name, spec))
    for (const file of from) {
      const manifest = this.manifests.get(file) as Record<string, object>
      const reference = catalog === 'default' ? 'catalog:' : `catalog:${catalog}`
      manifest.dependencies = { ...manifest.dependencies, [name]: reference }
    }
  }

  private row(name: string, spec: string, type: DependencyType) {
    const pkg = this.packages.get(name)
    if (!pkg || pkg.fault) return null
    const operator = /^(\^|~|>=|=)?/.exec(spec)?.[0] ?? ''
    const installed = spec.slice(operator.length)
    const releases = offeredOf(pkg, installed)
    const versions = (youngest: number) =>
      releases.filter(({ ageDays = 400 }) => ageDays >= youngest).map(({ version }) => version)
    const found = targets(spec, versions(this.cooldownDays))
    const all = targets(spec, versions(0))
    const held = found.range !== all.range || found.latest !== all.latest
    if (!found.range && !found.latest && !held) return null
    return {
      range: found.range ? operator + found.range : null,
      latest: found.latest ? operator + found.latest : null,
      ...(held && { held }),
      marks: marksOf(pkg, releases, installed, type, held),
    }
  }

  build(): Project {
    const rows = new Map<string, ExpectedRow>()
    for (const { file, type, name, spec } of this.declared) {
      const key = `${name} ${spec} ${type}`
      const known = rows.get(key)
      if (known) {
        known.files.push(file)
        continue
      }
      const offered = this.row(name, spec, type)
      if (offered) rows.set(key, { name, spec, type, ...offered, files: [file] })
    }
    let workspace = ''
    if (this.catalogs.size > 0) {
      workspace = 'packages:\n  - packages/*\n'
      for (const [catalog, entries] of [...this.catalogs].sort()) {
        const indent = catalog === 'default' ? '  ' : '    '
        workspace += catalog === 'default' ? 'catalog:\n' : `catalogs:\n  ${catalog}:\n`
        for (const [name, spec] of entries) {
          workspace += `${indent}"${name}": ${spec}\n`
          const offered = this.row(name, spec, 'dependencies')
          if (!offered) continue
          const files = ['pnpm-workspace.yaml']
          rows.set(`${name} ${spec} ${catalog}`, {
            ...{ name, spec, type: 'dependencies', catalog, files },
            ...offered,
          })
        }
      }
    }
    return {
      ...(this.publicRegistry && { publicRegistry: this.publicRegistry }),
      files: {
        ...Object.fromEntries(
          [...this.manifests].map(([file, body]) => [file, `${JSON.stringify(body, null, 2)}\n`])
        ),
        ...(workspace && { 'pnpm-workspace.yaml': workspace }),
        ...this.extra,
      },
      packages: [...this.packages.values()],
      rows: [...rows.values()],
    }
  }
}

const WORDS = `atlas beacon cobalt drift ember fable grove harbor indigo jasper krill lumen
  meadow nectar onyx pebble quill raven saffron tundra umber velvet willow yarrow zephyr`.split(
  /\s+/
)
const SUFFIXES = ['core', 'cli', 'utils', 'react', 'plugin-node', 'types', 'config', 'loader-dev']
const SCOPES = ['@acme', '@lab', '@tidepool-labs']
const TITLES = ['Prototype pollution', 'Regular expression denial of service', 'Path traversal']

/** A made-up package with a history, and a version from early in it to declare. */
function inventPackage(random: Random, index: number): { pkg: LabPackage; installed: string } {
  const base = `${random.pick(WORDS)}-${random.pick(SUFFIXES)}-${index}`
  const name = random.chance(0.3) ? `${random.pick(SCOPES)}/${base}` : base
  const major = random.int(0, 6)
  const minor = random.int(0, 12)
  const installed = `${major}.${minor}.${random.int(0, 9)}`
  const versions = [installed]
  if (random.chance(0.5)) versions.push(`${major}.${minor}.${random.int(10, 30)}`)
  if (random.chance(0.5)) versions.push(`${major}.${minor + random.int(1, 9)}.0`)
  if (random.chance(0.45)) versions.push(`${major + random.int(1, 3)}.0.${random.int(0, 4)}`)
  if (random.chance(0.15)) versions.push(`${major + 4}.0.0-beta.${random.int(1, 9)}`)
  const releases: Release[] = versions.map((version) => ({ version }))
  if (random.chance(0.05)) releases.at(-1)!.deprecated = 'No longer maintained.'
  if (random.chance(0.05)) releases.at(-1)!.engines = '>=99'
  const advisories: Advisory[] = random.chance(0.12)
    ? [
        {
          title: random.pick(TITLES),
          severity: random.pick(['low', 'moderate', 'high', 'critical'] as const),
          vulnerable: `<=${installed}`,
        },
      ]
    : []
  const notes = Object.fromEntries(
    versions.map((version) => [version, `## ${version}\n\n- Change in ${version}\n- Another`])
  )
  return { pkg: { name, releases, advisories, notes }, installed }
}

const OPERATORS = ['^', '^', '^', '~', '', '>='] as const
const TYPES: DependencyType[] = [
  'dependencies',
  'dependencies',
  'dependencies',
  'devDependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]

/** How many versions packages in wide use have: most some dozens, a few thousands. */
const HISTORIES = [20, 40, 80, 150, 300, 1500]

/** Releases of earlier majors and nightly builds, none of which is ever offered. */
function pastOf(installed: string, count: number): Release[] {
  const major = semver.major(installed)
  return Array.from({ length: count }, (_, i) => ({
    version:
      major > 0 && i % 2 ? `${i % major}.${Math.floor(i / 40)}.${i % 40}` : `${installed}-dev.${i}`,
  }))
}

interface Shape {
  packages?: number
  workspaces?: number
  /** As many versions as real packages have, instead of a handful. */
  history?: boolean
  /** A third of the packages has a newest version that is not a day old. */
  young?: boolean
  packageManager?: string
  /** Days that the project holds young versions back for. */
  cooldownDays?: number
}

/** A repository of made-up packages. The same numbers give the same repository. */
export function randomProject(
  seed: number,
  { packages = 60, workspaces = 0, ...shape }: Shape = {}
): Project {
  const random = new Random(seed)
  // Apart, so that a project stays the same one with and without them.
  const more = new Random(seed + 1)
  const project = new ProjectBuilder()
  project.cooldownDays = shape.cooldownDays ?? 0
  const files = ['package.json']
  const { packageManager = 'pnpm@10.0.0' } = shape
  project.manifest('package.json', { name: 'lab', private: true, packageManager })
  for (let index = 0; index < workspaces; index++) {
    files.push(`packages/app-${index}/package.json`)
    project.manifest(files[index + 1])
  }
  for (let index = 0; index < packages; index++) {
    const { pkg, installed } = inventPackage(random, index)
    const newest = pkg.releases.toSorted((a, b) => semver.rcompare(a.version, b.version))[0]
    if (shape.young && newest.version !== installed && more.chance(0.35)) newest.ageDays = 0.5
    if (shape.history) pkg.releases.unshift(...pastOf(installed, more.pick(HISTORIES)))
    project.add(pkg)
    if (workspaces > 0 && random.chance(0.12)) {
      const catalog = random.chance(0.6) ? 'default' : 'legacy'
      project.catalog(catalog, pkg.name, `^${installed}`, [random.pick(files)])
      continue
    }
    // Some are declared more than once, now and then with another version or type.
    const places = workspaces > 0 ? random.int(1, 4) : 1
    const spec = random.pick(OPERATORS) + installed
    const type = random.pick(TYPES)
    for (const file of new Set(Array.from({ length: places }, () => random.pick(files)))) {
      const other = random.chance(0.1)
      project.declare(file, other ? random.pick(TYPES) : type, pkg.name, other ? installed : spec)
    }
  }
  return project.build()
}

/** One small project with one of everything the picker marks or treats specially. */
function mixed(): Project {
  const project = new ProjectBuilder()
  const root = 'package.json'
  project.manifest(root, { packageManager: 'npm@11.0.0' })
  const add = (
    name: string,
    type: DependencyType,
    spec: string,
    versions: string[],
    more: Partial<LabPackage> & { last?: Partial<Release>; every?: Partial<Release> } = {}
  ) => {
    const { last, every, ...rest } = more
    const releases: Release[] = versions.map((version) => ({ version, ...every }))
    Object.assign(releases[releases.length - 1], last)
    project.add({ name, releases, ...rest })
    project.declare(root, type, name, spec)
  }
  const severity = (level: Advisory['severity']) => ({
    advisories: [{ title: `A ${level} problem`, severity: level, vulnerable: '<1.5.0' }],
  })
  add('both-targets', 'dependencies', '^1.0.0', ['1.0.0', '1.9.0', '4.0.0'], {
    description: 'Has an update in range and a major one.',
    notes: {
      '4.0.0': `# 4.0.0\n\n${Array.from({ length: 80 }, (_, i) => `- Breaking change ${i + 1}`).join('\n')}`,
      '1.9.0': '- Small fix',
    },
  })
  add('range-only', 'dependencies', '^1.0.0', ['1.0.0', '1.0.1'])
  add('major-only', 'dependencies', '^1.0.0', ['1.0.0', '2.0.0'])
  add('exact-pin', 'dependencies', '1.0.0', ['1.0.0', '1.1.0', '2.0.0'])
  add('tilde', 'dependencies', '~1.0.0', ['1.0.0', '1.0.9', '1.9.0'])
  add('zero-minor', 'dependencies', '^0.2.3', ['0.2.3', '0.2.9', '0.9.1'])
  add('up-to-date', 'dependencies', '^1.0.0', ['1.0.0'])
  add('@acme/scoped', 'dependencies', '^1.0.0', ['1.0.0', '1.2.0'])
  add('@acme/scoped-peer', 'peerDependencies', '^1.0.0', ['1.0.0', '1.2.0', '2.0.0'])
  add('dev-tool', 'devDependencies', '^1.0.0', ['1.0.0', '1.2.0'])
  add('optional-thing', 'optionalDependencies', '^1.0.0', ['1.0.0', '1.2.0'])
  add('prerelease', 'dependencies', '^16.0.0-preview.2', ['16.0.0-preview.2', '16.0.0-preview.10'])
  add('deprecated', 'dependencies', '^1.0.0', ['1.0.0', '1.2.0'], {
    every: { deprecated: 'Use both-targets instead.' },
  })
  add('taken-back', 'dependencies', '^1.0.0', ['1.0.0', '1.2.0', '2.0.0'], {
    last: { deprecated: 'Published by accident.' },
  })
  add('above-the-tag', 'dependencies', '^1.0.0', ['1.0.0', '1.2.0', '2.0.0'], {
    tags: { latest: '1.2.0' },
  })
  add('needs-newer-node', 'dependencies', '^1.0.0', ['1.0.0', '1.2.0'], {
    last: { engines: '>=99' },
  })
  add('low-risk', 'dependencies', '^1.0.0', ['1.0.0', '1.5.0'], severity('low'))
  add('moderate-risk', 'dependencies', '^1.0.0', ['1.0.0', '1.5.0'], severity('moderate'))
  add('high-risk', 'dependencies', '^1.0.0', ['1.0.0', '1.5.0'], severity('high'))
  add('critical-risk', 'devDependencies', '^1.0.0', ['1.0.0', '1.5.0'], severity('critical'))
  add(
    'a-package-whose-name-is-much-too-long-for-its-column-in-the-list',
    'dependencies',
    '^1.0.0',
    ['1.0.0', '1.2.0', '2.0.0']
  )
  return project.build()
}

/** Registry text that tries to break out of its place on the screen, and lookups that fail. */
function hostile(): Project {
  const project = new ProjectBuilder()
  const root = 'package.json'
  project.manifest(root, { packageManager: 'npm@11.0.0' })
  const injection =
    '\x1b[2J\x1b[H\x1b[31mPWNED\x1b]0;PWNED\x07\x1b]52;c;UFdORUQ=\x07\r\x9b31m\u202e'
  const add = (name: string, more: Partial<LabPackage> = {}, last: Partial<Release> = {}) => {
    const releases: Release[] = [
      { version: '1.0.0' },
      { version: '1.2.0' },
      { version: '2.0.0', ...last },
    ]
    project.add({ name, releases, ...more })
    project.declare(root, 'dependencies', name, '^1.0.0')
  }
  add('escape-codes', {
    description: injection,
    notes: { '2.0.0': `${injection}\n\n${injection}`, '1.2.0': injection },
    advisories: [{ title: injection, severity: 'high', vulnerable: '*' }],
  })
  add('escape-deprecated', {}, { deprecated: injection })
  add('wide-text', {
    description: '日本語の説明文 '.repeat(20) + '👩‍👩‍👧‍👦 🇪🇪 ✔️ '.repeat(10),
    notes: { '2.0.0': '한국어 릴리스 노트 '.repeat(60), '1.2.0': '✨ '.repeat(200) },
  })
  add('one-long-word', { description: 'x'.repeat(600), notes: { '2.0.0': 'y'.repeat(5000) } })
  add('endless-notes', {
    notes: { '2.0.0': Array.from({ length: 2000 }, (_, i) => `- Line ${i + 1}`).join('\n') },
  })
  add('blank-notes', { description: '', notes: { '2.0.0': '\n\n\n', '1.2.0': '\t\t' } })
  add('missing-package', { fault: 'missing' })
  add('broken-lookup', { fault: 'error' })
  add('garbage-answer', { fault: 'garbage' })
  project.add({
    name: 'long-version',
    releases: [{ version: '1.0.0-alpha.1' }, { version: `1.0.0-beta.${'20261224'.repeat(6)}` }],
  })
  project.declare(root, 'dependencies', 'long-version', '^1.0.0-alpha.1')
  return project.build()
}

/** A week of cooldown, over packages with young versions, old ones, and both. */
function cooldown(): Project {
  const project = new ProjectBuilder()
  project.cooldownDays = 7
  // Where a cooldown asks for less than whole documents.
  project.publicRegistry = true
  project.manifest('package.json', { packageManager: 'npm@11.0.0' })
  project.extra['inup.config.json'] = `${JSON.stringify({ minimumReleaseAge: 7 * 24 * 60 })}\n`
  const add = (name: string, ...releases: [string, number][]) => {
    project.add({ name, releases: releases.map(([version, ageDays]) => ({ version, ageDays })) })
    project.declare('package.json', 'dependencies', name, '^1.0.0')
  }
  add('all-old', ['1.0.0', 400], ['1.2.0', 30], ['2.0.0', 20])
  add('all-young', ['1.0.0', 400], ['1.2.0', 2], ['2.0.0', 1])
  add('also-young', ['1.0.0', 400], ['1.0.1', 0])
  add('young-major', ['1.0.0', 400], ['1.2.0', 30], ['2.0.0', 3])
  add('young-minor', ['1.0.0', 400], ['1.1.0', 30], ['1.2.0', 3])
  return project.build()
}

/** Nothing to upgrade. */
function current(): Project {
  const project = new ProjectBuilder()
  project.manifest('package.json', { packageManager: 'npm@11.0.0' })
  for (const name of ['one', 'two', '@acme/three']) {
    project.add({ name, releases: [{ version: '1.0.0' }] })
    project.declare('package.json', 'dependencies', name, '^1.0.0')
  }
  return project.build()
}

const OUTPUT = ['target', 'generated', 'tmp', 'public/static']

/**
 * The monorepo with 40,000 folders of build output beside it, which git ignores. None has a name
 * that inup leaves out by itself, such as dist.
 */
function withOutput(): Project {
  const project = randomProject(2, { packages: 180, workspaces: 14 })
  const ignored = ['node_modules', ...OUTPUT].map((folder) => `${folder}/\n`).join('')
  project.files['.gitignore'] = ignored
  project.output = Array.from(
    { length: 40_000 },
    (_, i) => `${OUTPUT[i % OUTPUT.length]}/${Math.floor(i / 800)}/${i}/out.o`
  )
  project.git = true
  return project
}

/** A workspace that takes every folder for a place where a member may be. */
function listsEverything(): Project {
  const project = withOutput()
  project.files['pnpm-workspace.yaml'] = project.files['pnpm-workspace.yaml'].replace(
    '- packages/*',
    "- '**'"
  )
  return project
}

/** A patch for the version in use, of a package that has no other: pnpm installs that one patched. */
function patched(): Project {
  const project = withOutput()
  const listed = new Set(project.rows.map((row) => row.name))
  const { name, releases } = project.packages.find(
    (pkg) => !listed.has(pkg.name) && project.files['package.json'].includes(`"${pkg.name}"`)
  ) as LabPackage
  const file = `patches/${name.replace('/', '__')}@${releases[0].version}.patch`
  project.files[file] = `diff --git a/index.js b/index.js\n`
  project.files['pnpm-workspace.yaml'] +=
    `patchedDependencies:\n  '${name}@${releases[0].version}': ${file}\n`
  return project
}

/** pnpm 11 holds a version that is not a day old back by itself. `asked` writes that down. */
function pnpm11(asked: boolean): Project {
  const project = randomProject(4, {
    ...{ packages: 60, workspaces: 8, history: true, young: true },
    packageManager: 'pnpm@11.9.0',
    cooldownDays: asked ? 1 : 0,
  })
  if (asked) project.files['pnpm-workspace.yaml'] += 'minimumReleaseAge: 1440\n'
  return fromNpm(project)
}

const fromNpm = (project: Project): Project => ({ ...project, publicRegistry: true })

export const PRESETS: Record<string, { about: string; build: () => Project }> = {
  mixed: { about: 'one of every badge, operator and dependency type (npm, 19 deps)', build: mixed },
  hostile: { about: 'escape codes, wide text, endless notes, failing lookups', build: hostile },
  cooldown: { about: 'a week of cooldown over young and old versions', build: cooldown },
  current: { about: 'everything up to date', build: current },
  single: { about: 'one package.json with 60 dependencies', build: () => randomProject(1) },
  monorepo: {
    about: 'pnpm workspace: 15 projects, 180 packages, catalogs',
    build: () => randomProject(2, { packages: 180, workspaces: 14 }),
  },
  huge: {
    about: 'pnpm workspace: 121 projects, 1200 packages, catalogs',
    build: () => randomProject(3, { packages: 1200, workspaces: 120 }),
  },
  history: {
    about: '60 packages with as many versions as real ones have, 20,000 in all',
    build: () => fromNpm(randomProject(1, { history: true })),
  },
  pnpm11: {
    about: 'pnpm 11, young versions, long histories, its cooldown by default',
    build: () => pnpm11(false),
  },
  'release-age': {
    about: 'the same with the cooldown written in pnpm-workspace.yaml',
    build: () => pnpm11(true),
  },
  folders: {
    about: 'monorepo with 40,000 folders of build output that git ignores',
    build: withOutput,
  },
  star: { about: "the same, and the workspace lists '**'", build: listsEverything },
  patch: { about: 'the same, and a patch for one version of one package', build: patched },
}

/** A preset by name, or `random:<seed>` for a made-up workspace. */
export function buildPreset(name: string): Project {
  const seed = /^random:(\d+)$/.exec(name)?.[1]
  if (seed !== undefined) {
    const random = new Random(Number(seed))
    return randomProject(Number(seed), {
      packages: random.int(1, 150),
      workspaces: random.chance(0.6) ? random.int(1, 12) : 0,
    })
  }
  const preset = PRESETS[name]
  if (!preset) {
    throw new Error(
      `unknown preset "${name}": use ${Object.keys(PRESETS).join(', ')} or random:<seed>`
    )
  }
  return preset.build()
}

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal ${...} strings are what the config files hold

const OLD = 24 * 60

/** Hours since each version came out. The cooldowns below are all longer than an hour. */
const FRESH = { '1.0.0': OLD, '1.1.0': 1 }
export const PACKAGES = {
  plain: FRESH,
  'my-pkg': FRESH,
  'x-config': FRESH,
  '@evil/x-config': FRESH,
  '@myco/a': FRESH,
  '@mycorp/a': FRESH,
}
const ALL = Object.keys(PACKAGES)

/** What the variables in the config files stand for. `NOT_SET` is not. */
export const ENV = { DAYS: '3', DURATION: '3d', MINUTES: '4320', NAME: 'plain' }

/**
 * Ways to write a release-age cooldown, and the packages whose fresh version gets through.
 *
 * inup has to read each one as the package manager does: `test/integration` checks what inup offers,
 * `test/e2e/release-age.mjs` what the real package manager installs. Where that is something else,
 * `installs` says so: more packages, or null when it refuses the config. inup must never offer more.
 *
 * @typedef {object} Config
 * @property {'npm' | 'yarn' | 'pnpm' | 'bun'} pm
 * @property {string} name
 * @property {string} [project] the config file of the project
 * @property {string} [home] the one in the home directory
 * @property {string[]} offers
 * @property {string[] | null} [installs]
 */

/** @returns {Config} */
const config = (pm, name, project, offers, rest = {}) => ({ pm, name, project, offers, ...rest })

/** A week, and the packages that need not wait, as each package manager writes them. */
export const age = {
  npm: 'min-release-age=7\n',
  yarn: 'npmMinimalAgeGate: 7d\n',
  pnpm: 'minimumReleaseAge: 10080\n',
  bun: '[install]\nminimumReleaseAge = "7d"\n',
}
export const list = {
  npm: (...entries) => entries.map((entry) => `min-release-age-exclude[]=${entry}\n`).join(''),
  yarn: (...entries) => `npmPreapprovedPackages: ${JSON.stringify(entries)}\n`,
  pnpm: (...entries) => `minimumReleaseAgeExclude: ${JSON.stringify(entries)}\n`,
  bun: (...entries) => `minimumReleaseAgeExcludes = ${JSON.stringify(entries)}\n`,
}
const excluding = (pm, entry, offers, rest) =>
  config(pm, `excluding ${entry}`, age[pm] + list[pm](entry), offers, rest)

/** @type {Config[]} */
export const CONFIGS = [
  // How long.
  config('npm', 'an age with a comment', 'min-release-age=7 # one week\n', []),
  config('npm', 'an age from a variable', 'min-release-age=${DAYS}\n', []),
  config('npm', 'an age in quotes', 'min-release-age="7"\n', []),
  config('npm', 'an age below a [section]', '[x]\nmin-release-age=7\n', ALL),
  config('npm', 'an age of 0', 'min-release-age=0\n', ALL),
  config('yarn', 'an age with a unit', 'npmMinimalAgeGate: 7d\n', []),
  config('yarn', 'minutes', 'npmMinimalAgeGate: 1440\n', []),
  config('yarn', 'an age from a variable', 'npmMinimalAgeGate: "${DURATION:-1d}"\n', []),
  config('yarn', "a variable's fallback", 'npmMinimalAgeGate: "${NOT_SET:-1d}"\n', []),
  config('yarn', 'an age of 0', 'npmMinimalAgeGate: 0\n', ALL),
  config('pnpm', 'an age in quotes', 'minimumReleaseAge: "10080"\n', []),
  config('pnpm', 'an age from a variable', 'minimumReleaseAge: ${MINUTES}\n', []),
  config('pnpm', "a variable's fallback", 'minimumReleaseAge: "${NOT_SET:-10080}"\n', []),
  config('pnpm', 'an age of 0', 'minimumReleaseAge: 0\n', ALL),
  ...['"7d"', '"7 days"', '"1.5 hours"', "'2 weeks'", '"604800"', '604_800'].map((value) =>
    config('bun', `an age of ${value}`, `[install]\nminimumReleaseAge = ${value}\n`, [])
  ),
  config('bun', 'an age of "1s"', '[install]\nminimumReleaseAge = "1s"\n', ALL),
  config('bun', 'an age of 0', '[install]\nminimumReleaseAge = 0\n', ALL),
  config('bun', 'a name in quotes', '[install]\n"minimumReleaseAge" = "7d"\n', []),
  config('bun', 'a table in quotes', '["install"]\nminimumReleaseAge = "7d"\n', []),
  config('bun', 'an inline table', 'install = { minimumReleaseAge = "7d" }\n', []),
  ...['# ours', '', '[test]\ncoverage = true'].map((first) =>
    config('bun', `a BOM before ${JSON.stringify(first)}`, `\uFEFF${first}\n${age.bun}`, [])
  ),
  config('yarn', 'a BOM before a comment', `\uFEFF# ours\n${age.yarn}`, []),
  config('pnpm', 'a BOM before a comment', `\uFEFF# ours\n${age.pnpm}`, []),

  // For which packages: an entry means less in some package managers.
  excluding('npm', '@myco/*', ['@myco/a']),
  excluding('npm', '@my*', []),
  excluding('npm', '*-config', [], { installs: ['x-config'] }),
  excluding('npm', 'plain@1.1.0', []),
  excluding('npm', 'plain,my-pkg', ['plain', 'my-pkg']),
  excluding('npm', '${NAME}', ['plain']),
  excluding('yarn', '@myco/*', ['@myco/a']),
  excluding('yarn', '@my*', []),
  excluding('yarn', '*-config', [], { installs: ['x-config'] }),
  excluding('yarn', 'plain@^1.0.0', ['plain']),
  excluding('pnpm', '@myco/*', ['@myco/a']),
  excluding('pnpm', '@my*', ['@myco/a', '@mycorp/a']),
  excluding('pnpm', '*-config', ['x-config', '@evil/x-config']),
  excluding('pnpm', 'plain@1.0.5 || 1.1.0', ['plain']),
  excluding('bun', '@myco/*', []),
  excluding('bun', 'plain@^1.0.0', []),
  excluding('bun', 'plain@1.0.5 || 1.1.0', ['plain']),
  // `!name` takes a package back out in inup's own list only.
  excluding('npm', '!plain', []),
  excluding('yarn', '!plain', [], { installs: ALL.filter((name) => name !== 'plain') }),
  excluding('pnpm', '!plain', [], { installs: ALL.filter((name) => name !== 'plain') }),
  excluding('pnpm', '!@myco/a', [], { installs: null }),
  excluding('bun', '!plain', []),

  // The age in one file, the list in another.
  config('npm', 'the list in the project, the age in the home', list.npm('plain'), ['plain'], {
    home: age.npm,
  }),
  config('npm', 'a list in both files', list.npm('my-pkg'), ['my-pkg'], {
    home: age.npm + list.npm('plain'),
  }),
  config('yarn', 'the list in the project, the age in the home', list.yarn('plain'), ['plain'], {
    home: age.yarn,
  }),
  config('yarn', 'a list in both files', list.yarn('my-pkg'), ['plain', 'my-pkg'], {
    home: age.yarn + list.yarn('plain'),
  }),
  config(
    'bun',
    'the list in the project, the age in the home',
    `[install]\n${list.bun('plain')}`,
    ['plain'],
    { home: age.bun }
  ),
  config('bun', 'a list in both files', `[install]\n${list.bun('my-pkg')}`, ['my-pkg'], {
    home: age.bun + list.bun('plain'),
  }),
]

/** The files these go into, and the lockfile that tells the package managers apart. */
export const FILES = {
  npm: { project: '.npmrc', home: '.npmrc', lock: 'package-lock.json' },
  yarn: { project: '.yarnrc.yml', home: '.yarnrc.yml', lock: 'yarn.lock' },
  pnpm: { project: 'pnpm-workspace.yaml', lock: 'pnpm-lock.yaml' },
  bun: { project: 'bunfig.toml', home: '.bunfig.toml', lock: 'bun.lock' },
}

/**
 * A workspace root that asks for two days, and a member that asks for none. The install runs at the
 * root, where no package manager looks at the member's file.
 */
export const MEMBER_CONFIGS = [
  { pm: 'npm', root: 'min-release-age=2\n', member: 'min-release-age=0\n' },
  { pm: 'yarn', root: 'npmMinimalAgeGate: 2d\n', member: 'npmMinimalAgeGate: 0\n' },
  {
    pm: 'bun',
    root: '[install]\nminimumReleaseAge = "2d"\n',
    member: '[install]\nminimumReleaseAge = 0\n',
  },
]

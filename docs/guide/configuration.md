# Configuration

inup needs no configuration to run. When you want persistent project rules, add an `inup.config.jsonc` file. The quickest start is `inup --init`: it writes one with every field documented inline, and asks before replacing a config that is already there.

inup looks for its config from the working directory upward to the filesystem root, and uses the first directory that has one. In a directory, these names count, in this order:

1. `inup.config.jsonc`
2. `inup.config.json`, for plain JSON

(`.inuprc` and `.inuprc.json`, which older versions of `--init` wrote, are still read, between the two. If you have one, run `inup --init` to replace it.)

The first file found wins and inup stops looking: configs are never merged, and no other file stands in for a broken one. If a directory has more than one, inup warns and names the ones it ignores. If that file can't be parsed, inup exits with an error (code 2) naming the file and where parsing failed, instead of running without your settings. A field inup doesn't recognize, usually a typo, is ignored with a warning that names it. So is a value of the wrong type, such as `"ignore": "react"` instead of a list, and a list entry that isn't a string: the warning has the field and the value, and the run goes on without it.

Every mode honors it — the interactive picker, `--json`, `--check` and `--apply`. A package the config excludes is never reported or written.

`//` line comments, `/* ... */` block comments and trailing commas are allowed in either file name — inup strips them before parsing, so the file can document itself. A byte order mark at the start is fine too, and an empty file (or one that is all comments) means the defaults, with a warning.

## Editor autocomplete

inup ships a JSON schema for its config, so editors can autocomplete field names, show what each one does and flag typos and out-of-range values. The template `inup --init` writes already points at it:

```jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/inup@1/config-schema.json",
  "ignore": ["@babel/*"],
}
```

- **VS Code** downloads schemas only from domains you trust. The first time, it marks `$schema` with "Location … is untrusted"; use the quick fix and pick **Trust URI** to allow this one address.
- **Offline, or without the prompt:** if inup is in your `devDependencies`, point at the copy in the package instead, relative to the config file: `"$schema": "./node_modules/inup/config-schema.json"`. That file is missing when you run inup with `npx` or from a global install, so the URL above is the default.
- Prefer `inup.config.jsonc` for a commented file. Editors open `.json` files as strict JSON, so without the schema loaded they flag comments and trailing commas as errors; `.jsonc` files never get those errors.

## Example

```jsonc
{
  "$schema": "https://cdn.jsdelivr.net/npm/inup@1/config-schema.json",
  "ignore": ["@babel/*", "eslint-*", "typescript"],
  "only": ["@myco/*", "react", "react-dom"],
  "ignoreMajor": ["@tiptap/*"],
  "exclude": ["fixtures", "examples/.*"],
  "scanDirs": ["lib"],
  "minimumReleaseAge": 10080,
  "minimumReleaseAgeExclude": ["@myco/*"],
  "showPeerDependencyVulnerabilities": false,
  "showOptionalDependencyVulnerabilities": false,
  "verify": "npm test"
}
```

## Fields

### `ignore`

Packages to skip during upgrade checks. Supports exact names and glob patterns:

- `"lodash"` — exact match
- `"@babel/*"` — every package in a scope
- `"eslint-*"` — wildcard, `*` matches any sequence, `?` matches one character

The same syntax works ad hoc via `--ignore` on the command line.

An ignored package isn't checked for known vulnerabilities either. So that nobody takes that for a clean result, the reports name the ignored packages as not checked, and `--json` lists them in `ignored`. To keep a package on its major but still hear about vulnerabilities, use [`ignoreMajor`](#ignoremajor).

### `only`

Check only these packages, as if every run named them on the command line (`inup react react-dom`). Same pattern syntax as `ignore`, which still applies on top. Nothing else is looked up in the registry, so it's fast in a big monorepo.

- Packages named on the command line replace this list for that run, and `inup "*"` checks everything.
- A pattern that matches no dependency gets a warning, so a typo never looks like "up to date".
- The picker's header and the start of a headless run name the packages the run is limited to.
- `inup -g` leaves it out: it belongs to the project, not to your global packages.

```json
{
  "only": ["@myco/*"]
}
```

### `ignoreMajor`

Packages whose **major** updates are suppressed — minor and patch updates still show. Below `1.0.0` the breaking slot moves right, as in npm's `^`: a new `0.y` minor (or a new `0.0.z` patch) counts as a major here too, whatever stands before the version: `0.2.3`, `>=0.2.3` and `~0.0.7` are held as well. Same pattern syntax as `ignore`. Use it for dependencies you deliberately keep on their current major (a UI kit mid-migration, a framework pinned by a peer range) without losing sight of safe in-range bumps.

- A package whose only available update is a new major is treated as up to date. If its version has a known vulnerability, the reports still say so, and whether the new major fixes it, also when that one is inside the [release-age cooldown](#minimumreleaseage) as well.
- When an in-range update exists, the package shows with the in-range target; the major is never offered — the interactive picker won't select it, and `--apply --target latest` holds the package to its in-range bump.
- `--json` reports such entries with `"hasMajorUpdate": false` and `"majorIgnored": true` (the `latest` field stays truthful).

```json
{
  "ignoreMajor": ["@tiptap/*"]
}
```

### `exclude`

Directory patterns to skip while discovering `package.json` files, as regular expressions. They are matched against the path from the config file's directory, with forward slashes, so `^packages/legacy` means the same directory wherever in the repo you run inup. If you run inup inside a directory a pattern excludes, that directory is scanned anyway.

It is also the way to leave out a `package.json` that is broken on purpose, such as a test fixture, which would make `--check` exit `2`: `"exclude": ["^test/fixtures/broken"]`.

The `--exclude` flag takes the same patterns, matched from the directory inup runs in.

### `scanDirs`

Directory names to scan even though they are on the default skip list (`node_modules`, `dist`, `build`, `coverage`, `out`, `lib`, `es`, `esm`, `cjs`, plus anything starting with `.` or `__`). Use this when a real package lives under e.g. `lib/`.

### `showPeerDependencyVulnerabilities`

Show vulnerability badges for `peerDependencies` in the package list. Defaults to `false` so peer-dependency risk stays hidden unless you opt in.

### `showOptionalDependencyVulnerabilities`

Show vulnerability badges for `optionalDependencies`. Defaults to `false`.

### `concurrency`

Pin registry-fetch parallelism for this project (integer 1–24) and disable adaptive ramping — an escape hatch for known-slow or metered connections. The `--concurrency` flag overrides it.

### `native`

Fetch and parse registry data with inup's native core, written in Rust. On large projects it uses about half the CPU and a quarter less memory, and the package list stays responsive while it loads. Defaults to `true`; set `false` to keep native code off a project. `--native` and `--no-native` override it for a single run.

The core for your platform (about 1.5 MB) is an optional dependency of inup, so your package manager installs it together with inup and the first run already uses it. inup checks it against the hash built into your copy of inup on every run, and doesn't load a core that differs.

Some installs come without it: with `--omit=optional`, from a mirror that doesn't have the package, or from a lockfile written on another platform. Then the first interactive run downloads the core from your npm registry, checks it against the checksum the registry publishes and against the same hash, and caches it. That run still uses the standard core, and later runs use the native one. Scripted runs (`--json`, `--check`, `--apply`, CI) use a cached core but don't download one unless you pass `--native` or set `"native": true`, so they never wait on the download.

The core has a package of its own for each platform, named `inup-*`. If your package manager holds back new releases and you exempt `inup` from that, exempt `inup-*` too: otherwise pnpm in strict mode and Yarn stop the install of a new inup.

Available for macOS, Linux (glibc and musl) and Windows, on x64 and arm64. With Bun as the runtime it needs Bun 1.2 or newer. Wherever the native core can't be installed, downloaded or loaded, inup quietly uses the standard core — `--debug` logs which one is active.

### `verify`

A command your upgrades must keep passing, usually your tests. After you upgrade, in the picker or with `--apply`, inup runs it in the directory inup runs in. If it fails, inup puts back every file the upgrade wrote (`package.json`, `pnpm-workspace.yaml` and the lockfiles), installs again, and retries one package at a time, keeping each upgrade the command passes with and reverting the rest, those that can't be installed included. A package declared in several workspaces is kept or reverted everywhere at once.

```json
{
  "verify": "npm test"
}
```

inup also runs the command before upgrading, and stops if it already fails: it couldn't tell which upgrade broke it. `--verify <command>` replaces it for one run and `--no-verify` skips it. Runs that write nothing (`--json` or `--check` without `--apply`) don't use it, and neither does `-g`, because a global install can't be put back.

In the [GitHub Action](github-action.md), the pull request keeps only the upgrades the command passes with. Install your dependencies in a step before the Action, so the command can run before upgrading.

### `minimumReleaseAge`

Supply-chain cooldown, in **minutes** (matching pnpm's setting of the same name). Versions published more recently than this are not offered as upgrade targets — in the picker, in reports, or under `--apply`. Freshly published versions are the ones most likely to be a compromised release nobody has caught yet. `0` disables it; `10080` is 7 days. The `--minimum-release-age` flag overrides it.

**Already set in your package manager?** Leave this out. When neither the flag nor this field is set, inup uses the cooldown your package manager is configured with, including its exclusions:

| Package manager | File | Settings |
| --- | --- | --- |
| pnpm | `pnpm-workspace.yaml` | `minimumReleaseAge` (minutes), `minimumReleaseAgeExclude` |
| Yarn | `.yarnrc.yml` | `npmMinimalAgeGate` (minutes, or a duration such as `3d`), `npmPreapprovedPackages` |
| npm | `.npmrc` | `min-release-age` (days), `min-release-age-exclude` |
| Bun | `bunfig.toml` | `[install]` `minimumReleaseAge` (seconds, or a duration such as `"3d"`), `minimumReleaseAgeExcludes` |

inup reads the files up to the repository root, nearest first, then the one in your home directory (Yarn, npm and Bun), and only the one in your home directory with `-g`. In a package of a workspace it starts at the workspace root: the install runs there, and npm and Bun ignore the package's own file anyway. The cooldown and the exclusions can be in different files, as they can for the package manager: each comes from the nearest file that has it, and Yarn adds up the exclusions of all files. A variable such as `${AGE}` or `${AGE:-1d}` in the value is filled in where the package manager does that. Scripted runs print where the cooldown came from, and the `--json` report has it in `cooldown.source`. To turn it off for inup alone, set this field to `0`.

An exclusion never means more to inup than to the package manager, or inup would offer a version your install refuses. npm takes names and patterns but no versions, and Bun takes names and exact versions but no patterns, so inup skips the others there. A pattern that starts with a wildcard (`*-config`), or has one in the scope alone (`@my*`), is skipped for npm and Yarn, where `*` stops at the slash of a scoped name.

These are not read. If your cooldown is set in one of them, set this field too:

- a default built into the package manager, such as the one day of newer pnpm and Yarn versions
- environment variables such as `npm_config_min_release_age`, and Yarn's per-scope gates
- pnpm's global `config.yaml`, and `minimum-release-age` in an `.npmrc` (pnpm 10)
- npm's `before`, a date instead of an age
- Bun's `$XDG_CONFIG_HOME/.bunfig.toml`

**A security fix can be too young as well.** When the installed version has a known vulnerability and the version that fixes it is still held back, inup doesn't install the fix, but it doesn't call the project up to date either. The report, stderr with `--apply` and `--json`, the picker and the GitHub Action's PR body all name the version, how long it has to wait, and the line to add if you don't want to: `"name@version"` in `minimumReleaseAgeExclude`, or in the package manager's own list when the cooldown comes from there. `--check` exits `1` until the fix is in.

If you set a cooldown here or with the flag and your package manager has one too, that one still holds the install. The line then names both lists, unless the version is old enough or already exempt for the package manager. This counts the day that Yarn 4.15.0 and newer have built in, where `packageManager` in `package.json` says the version of Yarn.

**The installed version can be the fresh one.** When it came out within the cooldown, has a known vulnerability, and nothing newer fixes it, inup says so as well, and `--check` exits `1`: it may be a bad release that an older version is safe from. inup never calls an older version a fix, and doesn't go back to one by itself. This goes by the lowest version your range allows. A newer one that only `node_modules` has is named by `inup --agent`, not by the other reports.

Unlike other tools' cooldowns, inup does not skip silently: a withheld version shows a `[HELD]` badge in the picker, appears in the `heldByCooldown` array of the `--json` report, and gets its own table in the GitHub Action's PR body.

A `[HELD]` badge on a row means that package has an upgrade you can take *and* something newer that was withheld; press `i` to see which version and how old it is. A package whose *every* newer version is inside the window is no longer outdated, so it has no row at all; the picker header counts those separately as "fully held", and `c` brings them into the list. They can't be selected, because there is nothing to upgrade to yet. One whose installed version has a known vulnerability is in the list without `c`; `i` says whether a held version fixes it. When the others are all that is left, the picker closes once the scan and the audit finish and the summary counts them, unless `c` has them on screen (inup remembers the toggle).

Registries that don't expose publish times are unaffected — the policy acts only on positive evidence.

Only a package's full registry metadata has publish times, and it is several times larger than the abbreviated one, which says when the package last changed. On the public npm registry (`registry.npmjs.org`, `registry.yarnpkg.com`) inup reads the abbreviated one first. Of a package that changed within the cooldown it then asks for the end of the full one, where the publish times are, and it loads the whole only when the end doesn't have them. Nothing else can be too new. On any other registry it loads every package in full, because a mirror or a proxy may keep an older time of the last change than its newest version. What is held back is the same either way.

### `minimumReleaseAgeExclude`

Packages exempt from `minimumReleaseAge` — typically your own first-party packages, which you want immediately. Same pattern syntax as `ignore`, and two more forms:

- `"webpack@5.102.1"` or `"webpack@4.47.0 || 5.102.1"` exempts only those versions, for example a security fix you have checked and don't want to wait for. A range (`"webpack@^5.0.0"`) reaches a prerelease only if it names one.
- `"!@myco/legacy"` takes a package back out of a pattern such as `"@myco/*"`. Write this here only, not in the list of your package manager: npm and Bun do nothing with it, pnpm refuses it for a scoped name, and in pnpm and Yarn a `"!name"` on its own exempts every *other* package.

## Environment variables

- `CI` — when set to anything other than `false`, `0` or an empty value, inup runs headless (report mode) instead of opening the UI
- `NO_COLOR` — any non-empty value turns colored output off, same as `--no-color`
- `FORCE_COLOR` — keeps colored output on, even when output is piped or `NO_COLOR` is set; `--no-color` still turns it off

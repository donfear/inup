# FAQ & troubleshooting

## Does inup edit my files or run install?

It depends on the mode:

- **Interactive** (the default): nothing is written until you confirm. When you press `Enter` on your selection, inup bumps `package.json` (and `pnpm-workspace.yaml` for catalog entries) and runs your package manager's install to update the lockfile.

  Before that it lists what it will write. A package is one line while all of it goes to the same version. When its rows go to different ones, each has a line, with the declared version and where it is declared: `react ^17.0.2 → ^19.0.0 (latest, major, peer)`.

  You don't have to wait for the list to finish loading. `m` and `l` also select the packages that come in later, with the filter that was on when you pressed them, until you press `u`; a row you change yourself stays as you left it. With only vulnerable packages shown (`v`), they also select the ones the security audit is still to find. The line below the list says so for as long as that lasts. If you press `Enter` before everything has loaded, inup says how many packages are not included, and `N` takes you back to the list.
- **`--json` and `--check`**: **read-only** — they report and exit, never touching `package.json` or the lockfile.
- **`--apply`**: the only non-interactive write path — it applies the bumps and runs install. See [CI & scripting](ci.md).

By default the range prefix is preserved (`^`/`~`); pass [`--save-exact`](cli.md) to write exact versions instead.

## Why is a package (or directory) being skipped?

A few things cause inup to skip something:

- **Ignored packages** — anything matching `ignore` in [the config file](configuration.md) or `-i, --ignore` (glob supported, e.g. `@babel/*`).
- **Excluded directories** — anything matching `exclude` in the config file or `-e, --exclude` (regex).
- **Default skip list** — inup does not descend into `node_modules`, `dist`, `build`, `coverage`, `out`, `lib`, `es`, `esm`, or `cjs`, nor into directories whose name starts with `.` or `__` (`.yarn`, `__fixtures__`, `__mocks__`, …). If a real package lives under one of those (e.g. `lib/`), add it to `scanDirs` in the config file.
- **Links that lead out of the folder** — a linked folder or `package.json` whose real place is outside the folder inup runs in belongs to another project, so inup neither checks nor changes it. A line on stderr names it. Links that stay inside are followed.
- **Scan depth** — package discovery stops at `--max-depth` (default `10`) directories deep.
- **Specifiers inup can't bump safely** — only a plain version (`1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`, `=1.2.3`) is upgraded. Ranges such as `^17.0.0 || ^18.0.0`, `>=1.2.0 <2.0.0` or `1.x`, tags such as `latest`, and `workspace:`, `npm:`, `patch:`, git, URL or path specs are left as written. A range is named as not checked (a warning, and `skipped` in [the JSON report](json-schema.md#skipped)), so that it doesn't pass for up to date. The others are not listed, and neither is `*`. A range under `peerDependencies` is not warned about, because it says what a library works with rather than anything out of date, and `--apply` never writes it; `--json` and `--agent` still list it.
- **A `catalog:` reference without an entry** — inup reads catalogs from `pnpm-workspace.yaml` only. A reference it finds no entry for is named as not checked, also with the catalogs of Yarn or Bun.
- **A folder that can't be opened** — named in a warning and in `unreadableFolders`. `--check` doesn't fail for it.
- **Packages of your own workspace** — a dependency by version that your package manager links to one of them. See below.

## What about dependencies between the packages of my workspace?

Take `"@acme/ui": "^1.0.0"` in one package of a workspace, where `@acme/ui` is another one. The registry may have a package of that name too, which need not be yours. So inup asks first what your package manager does with it:

| Your package manager | It takes your package when its version fits the range |
| --- | --- |
| npm, Yarn 1 | always |
| Yarn 2 and newer | unless `enableTransparentWorkspaces` is `false` |
| Bun | unless `linkWorkspacePackages` is `false`, in `bunfig.toml` or as `link-workspace-packages` in `.npmrc` |
| pnpm 8 and older | unless `link-workspace-packages` is `false` |
| pnpm 9 | when `link-workspace-packages` is `true` in `.npmrc` |
| pnpm 10 and newer | when `linkWorkspacePackages` is `true` in `pnpm-workspace.yaml` (pnpm 10 also reads `.npmrc`) |

- **Linked:** inup leaves it alone. It isn't looked up, checked for advisories or listed, so inup never writes a range that your own package no longer fits. [pnpm can still take the registry's version](#pnpm-and-a-newer-version-on-the-registry) for the range as it is.
- **The range doesn't fit your version:** your package manager asks the registry for that name, so inup checks and upgrades it like any other, also when your package is private. A warning names it, and the version your own package has.
- **A peer range** installs nothing. One that fits your package is left out like any linked dependency, so it isn't raised to what the registry has. One that doesn't fit is looked up, without the warning.
- **The range fits, but pnpm isn't told to link:** the dependency comes from the registry too, with the same warning. If your package has `"private": true`, though, its name is not sent: it is listed as not checked, with the reason, and `--check` exits `2`. The same goes for a folder of the repository that isn't a member of the workspace. inup looks for such a workspace no higher than the root of the repository (the folder with `.git`), and without one, not in your home folder or above it.
- **pnpm, and nothing says which version:** when the range fits, and there is no `packageManager` in package.json and no `pnpm-lock.yaml`, pnpm versions differ in what they link. inup doesn't send the name, and says so.

A package can depend on its own name, such as `apps/storybook` that declares `storybook`. When its own version fits the range, npm, Yarn and Bun give it itself, so inup leaves it alone. Otherwise, and with pnpm, it means the one on the registry and is checked as usual. An alias (`npm:`), `workspace:`, `link:` and `file:` are left as written, whatever their name is.

### pnpm and a newer version on the registry

That inup leaves the range alone doesn't mean that pnpm keeps your package. With `preferWorkspacePackages` off, pnpm can take a newer version in the range from the registry, also in the install that `--apply` runs, and also if you change package.json by hand. This is what each version did with `"ui": "^1.0.0"`, linked to a `ui` 1.0.0 of the workspace, once the registry had a 1.9.0. The `update` commands were run in the root of the workspace:

| pnpm | No lockfile | `install`, nothing changed | `install` after another dependency was raised | `update` | `update -r` | `update -r ui` |
| --- | --- | --- | --- | --- | --- | --- |
| 8.15.9 | registry's | your package | registry's | registry's | registry's, `^1.9.0` written | registry's, `^1.9.0` written |
| 9.15.9 | registry's | your package | registry's | registry's, at the next install | registry's, `^1.9.0` written | registry's, `^1.9.0` written |
| 10.34.10 | registry's | your package | registry's | registry's, at the next install | registry's, `^1.9.0` written | registry's, `^1.9.0` written |
| 11.29.1 | registry's | your package | your package | your package | your package, `workspace:^` written | your package, `workspace:^` written |
| 12.31.0 | registry's | your package | your package | your package | your package | registry's, `^1.9.0` written |

"Registry's" is the registry's 1.9.0 in place of your package. pnpm 7 and older were not tried. In all of these cases, your package stayed with either of the following:

- Write `"ui": "workspace:^"`, which pnpm never takes from the registry.
- Turn on `preferWorkspacePackages`: `prefer-workspace-packages=true` in `.npmrc` for pnpm 8 and 9, `preferWorkspacePackages: true` in `pnpm-workspace.yaml` for pnpm 10 and newer. With it, `pnpm update -r` and `update -r ui` in pnpm 8 to 11 rewrite the range to `workspace:^`.

## Why isn't the newest version offered?

It is above the registry's `latest` tag, deprecated, a prerelease, or still inside your [release-age cooldown](configuration.md#minimumreleaseage). The reports and the package's details in the picker (`i`) say which. `npm view <name> dist-tags` shows where the tag is. See [which versions are offered](ci.md#which-versions-are-offered).

## How does inup know which package manager to use?

In this order, starting in the project's folder and going up to the root of the repository:

1. `packageManager` in package.json, for example `"packageManager": "pnpm@12.21.0"`.
2. The lockfile: `package-lock.json` or `npm-shrinkwrap.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lock` or `bun.lockb`. Of several, the one changed last, with a warning.
3. A `pnpm-workspace.yaml`, which only pnpm reads.

If there is none of these, it is npm. For a member of a workspace, inup starts at the workspace root.

A repository can hold projects with different package managers, such as a Yarn project in `examples/` of an npm repository. Each is installed with its own. `--package-manager npm|yarn|pnpm|bun` decides for all of them.

## Do private registries work?

Yes. inup asks the registry that your package manager would ask, for each scope and for everything else, and sends the credentials set for it. It reads the config of the project it scans (the `--dir` one when given), your own, and the global one:

| Package manager | Files, the first one that names a registry counts | Variables |
| --- | --- | --- |
| npm | `.npmrc` | `npm_config_registry` |
| pnpm 11 and newer | `registries` and `registry` in `pnpm-workspace.yaml`, then those in pnpm's global `config.yaml`, then `.npmrc`, pnpm's `auth.ini`, your own `.npmrc`, and `_auth` in `config.yaml` | `pnpm_config_registry`, `pnpm_config__auth`, `npm_config_registry` |
| pnpm 10 and older | `registries` in `pnpm-workspace.yaml`, then `.npmrc`, then pnpm's global `rc` | `npm_config_registry` |
| Yarn 2 and newer | `.yarnrc.yml` in the project, in all folders above it and in your home directory | `YARN_NPM_REGISTRY_SERVER` |
| Yarn 1 | `.npmrc`, then `.yarnrc` | `npm_config_registry`, `YARN_REGISTRY` |
| Bun 1.4 and newer | `bunfig.toml`, then `.bunfig.toml`, then `.npmrc` | `BUN_CONFIG_REGISTRY`, `npm_config_registry` |
| Bun before 1.4 | `.npmrc`, then `bunfig.toml` and `.bunfig.toml` | the same |

pnpm's global files are in `$XDG_CONFIG_HOME/pnpm` if that is set, else in `~/Library/Preferences/pnpm` on macOS, `%LOCALAPPDATA%\pnpm\config` on Windows and `~/.config/pnpm` elsewhere. pnpm 12.23 and newer look in `PNPM_CONFIG_HOME` instead, if that is set. With pnpm 11 and newer, `npmrcAuthFile` in `config.yaml`, `pnpm_config_npmrc_auth_file` or `pnpm_config_userconfig` can name another file to read in place of your own `.npmrc`, and inup reads that one. Not every version of pnpm 11 knows all of these places. inup goes by what your version reads.

A registry for the scope of a package beats a default one, also when that is in a file that comes first. There is one exception: with `registries` in `pnpm-workspace.yaml`, pnpm 10 forgets all registries in `.npmrc` files. A variable beats the default registry of the files.

With Bun, your own `.bunfig.toml` and `.npmrc` are the ones in `$XDG_CONFIG_HOME` if that is set. Bun 1.4 and newer go back to the `.npmrc` in your home directory if there is none, and 1.4.4 and newer first look for the one that `npm_config_userconfig` names.

inup also uses three things that the package manager ignores: every `.npmrc` with Yarn 2 and newer, `npm_config_registry` with pnpm 11 and newer, and with Bun the global `npmrc` and an `.npmrc` in your home directory that it passes over. They count only where nothing else names a registry for the package, because its name would go to the public one otherwise. The same goes for pnpm's global files and `pnpm_config_` variables when `packageManager` doesn't say which pnpm you use: a mirror that you set there is asked, whichever version you have.

Variables in the files are filled in where the package manager does that: `${NAME}` in `.npmrc` and `.yarnrc.yml`, `"$NAME"` in `bunfig.toml`.

In a package of a workspace, the files in the workspace root count, and not the package's own, as in npm, Bun and pnpm 11 and newer. Two kinds of files in the package do count, because the package manager reads them there: `.yarnrc.yml`, and the `.npmrc` with pnpm 10 and older and Yarn 1. In a project that lies in the folder of a workspace but isn't listed as a member, the root's `.npmrc` and `pnpm-workspace.yaml` count only with pnpm before 11.28 and pnpm 12.0 to 12.5, as in `pnpm add` and `pnpm update`.

inup reads the version of the package manager from `packageManager` in package.json, and for Yarn also from `yarn.lock`. If it isn't there and the answer depends on it, inup doesn't look up the packages in question, and a warning names the files.

### Which credentials are sent where?

A token is only ever sent to the registry it is written for: `//host/path/:_authToken` in an `.npmrc` (or `username`/`_password`, or the older `_auth`), `npmAuthToken` or `npmAuthIdent` beside `npmRegistryServer` in a `.yarnrc.yml` or below its address in `npmRegistries`, and `token` or `username` and `password` beside `url` in a `bunfig.toml`. `YARN_NPM_AUTH_TOKEN` for Yarn, and `BUN_CONFIG_TOKEN` or `NPM_CONFIG_TOKEN` for Bun, go to the default registry, whichever file names that, as they do in Yarn and Bun.

An `_auth` that stands alone in an `.npmrc` has no address. It goes to the default registry that its own file names, or another file of yours that comes after it, and to registry.npmjs.org if none does. An `_auth` in your own file never goes to a registry that only the project or a variable names. `npm_config__auth` goes to the default registry, whichever file names that, like the tokens in variables above. The exact way is to write the address with it: `//npm.example.com/:_auth=…`.

inup is stricter than Yarn with a token that stands alone, as `yarn npm login --scope acme` writes it into your own `.yarnrc.yml`. Yarn sends it to whatever registry the project names for that scope. inup doesn't, so that a project can't collect your tokens. If the registry refuses access for that reason, write the token for its address:

```yaml
npmRegistries:
  "https://npm.example.com":
    npmAuthToken: "${ACME_TOKEN}"
```

### Who learns the names of my private packages?

A package is looked up, and checked for security advisories, only on the registry that your config names for it. If it names one that inup can't use, for example `@acme:registry=${ACME_REGISTRY}` while that variable isn't set, or if one of the files can't be read or has a list where the address belongs, inup doesn't look those packages up. A warning names the file and the reason. It never tries the public registry instead.

If nothing names a registry for a package, it is looked up on registry.npmjs.org. So the name of a private package can still get there in these cases:

- **Its registry is set somewhere else**: in a `.env` file, or in the file of another package manager than the one the project uses, such as pnpm's global files for an npm project. inup doesn't read registries from those. Add a line `@acme:registry=https://…` to the `.npmrc` of the project or your own.
- **Its registry is set in a place that your version of pnpm doesn't read**, such as `config.yaml` with pnpm 10. pnpm would ask the public registry, and so does inup.
- **Its registry is set in a file that the project's `.npmrc` names with `globalconfig=`.** inup follows that for npm, but not for pnpm 9, which does it, too. Put the line into your own `.npmrc`.
- **Its registry is set in the config of a separate project below the folder where you start inup.** Only the config of the folder you start in counts. Start inup in that project, or name it with `--dir`.
- **It is a package of your workspace that your package manager fetches from the registry**, for a version your package doesn't have, or because pnpm isn't told to link and the package doesn't have `"private": true`. inup looks it up like any other, because your package manager does. See [dependencies between the packages of a workspace](#what-about-dependencies-between-the-packages-of-my-workspace).
- **A variable names the public registry.** `npm_config_registry` counts more than a `registry=` in any `.npmrc`, as in npm, except with pnpm 11 and newer. A registry for the scope still beats it.
- **Your registry redirects elsewhere**, to the public registry for example. inup follows a redirect, as npm, pnpm, Yarn and Bun do, and the request repeats the names there. A token doesn't go along, unless the address has the same scheme, host and port, or only changes from http to https on the same host.

If a registry refuses access (401 or 403), inup prints one warning naming that registry and how many packages it refused, so an expired or missing token doesn't look like packages that don't exist. The warning goes to stderr, so `--json` output stays clean, and it never includes the token.

## It printed JSON / a plain list instead of opening the UI

That's the headless fallback, and it's intentional. inup runs headless — never opening the interactive UI — when **any** of these is true:

- stdin or stdout isn't a TTY (e.g. piped: `inup | cat`, or redirected: `inup < /dev/null`),
- the `CI` environment variable is set to anything other than `false`, `0` or an empty value,
- you passed `--json`, `--check`, or `--apply`.

This keeps it from hanging a pipeline. To force the interactive picker, run it in a real terminal without those flags.

## How do I turn off colors?

Pass `--no-color`, or set the standard `NO_COLOR` environment variable. `FORCE_COLOR` is also respected. Useful for log files and CI output.

## It warned about a dirty working tree

In interactive mode, inup warns before changing anything if your git working tree has uncommitted changes, so an upgrade diff stays easy to review and revert. Commit or stash first, or continue past the prompt. Headless mode skips the prompt (it's read-only unless `--apply`).

## Does inup send any telemetry?

No. There is no tracking, no telemetry, and no data collection. Package metadata and security advisories come straight from your package registry, download counts from the npm downloads API, and changelogs/release notes from GitHub — nothing else leaves your machine.

## What Node version do I need?

Node `22.19` or newer (`engines.node`). `npx inup` uses your local Node; the [GitHub Action](github-action.md) defaults to Node 22.

## Still stuck?

Run with `--debug` to write a verbose log (`inup/inup-debug-YYYY-MM-DD.log` in your system temp directory; inup prints the full path when it starts), then [open an issue](https://github.com/donfear/inup/issues) with it attached.

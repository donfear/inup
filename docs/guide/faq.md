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
- **Scan depth** — package discovery stops at `--max-depth` (default `10`) directories deep.
- **Specifiers inup can't bump safely** — only a plain version (`1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`, `=1.2.3`) is upgraded. Ranges such as `^17.0.0 || ^18.0.0`, `>=1.2.0 <2.0.0` or `1.x`, tags such as `latest`, and `workspace:`, `npm:`, `patch:`, git, URL or path specs are left as written and not listed.

## How does inup know which package manager to use?

It auto-detects from your lockfile (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`/`bun.lock`). Force it with `--package-manager npm|yarn|pnpm|bun` when a repo has more than one lockfile.

## Do private registries and `.npmrc` work?

Yes. inup reads the `.npmrc` files that your package manager reads: the one of the project it scans (the `--dir` one when given), your own, and the global one. It understands scoped registries (`@scope:registry=…`) and credentials (`_authToken`, `username`/`_password`, legacy `_auth`), with `${ENV_VAR}` values filled in. A token is only ever sent to the registry its config binds it to, and an `_auth` without a registry only to the default registry of the file it is in.

In a package of a workspace, the `.npmrc` in the workspace root counts, and not the package's own, as in npm, Bun and pnpm 11 and newer. pnpm 10 and older and Yarn 1 read the package's own as well, so there it counts, too. In a project that lies in the folder of a workspace but isn't listed as a member, the root's `.npmrc` counts only with pnpm 10 and older, as in `pnpm add` and `pnpm update`.

inup reads the version from `packageManager` in package.json. If it isn't there and the answer depends on it, inup doesn't look up the packages in question, and a warning names the files.

### Who learns the names of my private packages?

A package is looked up, and checked for security advisories, only on the registry that your `.npmrc` files name for it. If they name one that inup can't use, for example `@acme:registry=${ACME_REGISTRY}` while that variable isn't set, or if one of the files can't be read, inup doesn't look those packages up. A warning names the file and the reason. It never tries the public registry instead.

If no `.npmrc` names a registry for a package, it is looked up on registry.npmjs.org. So the name of a private package can still get there in these cases:

- **Its registry is set somewhere else**: in `.yarnrc.yml` (the only file that Yarn 2 and newer look at), `.yarnrc`, `pnpm-workspace.yaml`, pnpm's own global config, a `pnpm_config_…` variable or `bunfig.toml`. inup doesn't read registries from those. Add a line `@acme:registry=https://…` to the `.npmrc` of the project or your own.
- **Its registry is set in a file that the project's `.npmrc` names with `globalconfig=`.** inup follows that for npm, but not for pnpm 9, which does it, too. Put the line into your own `.npmrc`.
- **Its registry is set in the `.npmrc` of a separate project below the folder where you start inup.** Only the config of the folder you start in counts. Start inup in that project, or name it with `--dir`.
- **It is a package of the workspace itself that others depend on by version**, such as `"@acme/ui": "^1.0.0"`. inup looks that up like any other. Write `workspace:^1.0.0` where your package manager knows it, or set a registry for the scope.
- **The variable `npm_config_registry` names the public registry.** It counts more than a `registry=` in any `.npmrc`, as in npm, and also with pnpm 11 and newer, which ignore it. A registry for the scope still beats it.
- **Your registry redirects to the public one.** A redirect is followed, and the request repeats the names.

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

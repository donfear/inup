# CLI reference

inup is a single command. Without flags it opens the interactive picker; with `--json`, `--agent`, `--check` or `--apply` (or when stdin or stdout isn't a TTY) it runs headless.

```bash
inup [options] [packages...]
```

Name packages to check only those: `inup react react-dom`, or with glob patterns, `inup "@babel/*" "eslint-*"` (quote them so your shell doesn't expand them). The registry is asked about nothing else, so it's fast in a big monorepo, and it works the same with `--json`, `--check` and `--apply`. A name that matches no dependency gets a warning, so a typo never looks like "up to date". The picker's header and the start of a headless run name the packages the run is limited to, so a missing comma can't slip by: `inup -i react react-dom` ignores react and checks only react-dom.

To limit every run, set [`only`](configuration.md#only) in the config file. Packages named on the command line replace that list for the run, and `inup "*"` checks everything.

## Options

| Flag | Description |
| --- | --- |
| `-d, --dir <path>` | Run in a specific directory (default: current directory) |
| `-e, --exclude <patterns>` | Exclude paths matching regex patterns, comma-separated |
| `-i, --ignore <packages>` | Ignore packages — comma-separated, glob supported (`@babel/*`) |
| `-g, --global` | Upgrade your globally installed packages instead of a project's, with npm (default), pnpm or Bun (`--package-manager`). Works in the picker and with `--json`, `--check` and `--apply`; upgrades run `npm install -g`, `pnpm add -g` or `bun add -g` |
| `--max-depth <number>` | Maximum directory depth for `package.json` discovery (default: 10) |
| `--init` | Create a commented `inup.config.jsonc` documenting every option, with editor autocomplete (asks before replacing a config) |
| `--package-manager <name>` | Use this package manager in every project: `npm`, `yarn`, `pnpm` or `bun` |
| `--concurrency <n>` | Pin registry-fetch parallelism (1–24) and disable adaptive ramping — for slow or metered connections |
| `--native` | Use the [native core](configuration.md#native) (on by default). If it was not installed with inup, download it for the next run, even with `--json`, `--check` or `--apply` |
| `--no-native` | Use the standard core for this run, even if the config file enables native |
| `--no-audit` | Skip the vulnerability check. With `--json`, `summary.vulnerable` is `null`; the picker shows "Audit off" and still runs the check when you press `s` |
| `--json` | Print a machine-readable JSON report and exit (read-only) |
| `--agent` | Print a short Markdown report for [AI agents](agents.md) and exit: vulnerable packages first, with the commands to run next (read-only). With `--apply`: what was written and what is left |
| `--changelog` | With `--agent` or `--json`: add the release notes of every version between the declared and the latest one, for the packages you name (`inup vite react --agent --changelog`). [Details](json-schema.md#releasehistory) |
| `-c, --check` | Exit non-zero if updates exist, or the cooldown holds back a security fix, without writing (for CI; read-only) |
| `--apply` | Non-interactively write upgrades and install (for CI/automation). Never rewrites `peerDependencies`, except through a [pnpm catalog entry](ci.md#--apply) that is a regular dependency elsewhere |
| `--verify <command>` | Run the command (for example `"npm test"`) before and after upgrading, in the picker or with `--apply`. If it fails after, inup puts every file back and retries one package at a time, keeping the upgrades the command passes with and reverting the rest. Refuses to start if the command already fails. Also via [the config file](configuration.md#verify) |
| `--no-verify` | Skip the `verify` command set in the config file for this run |
| `--target <level>` | With `--apply`: `minor` (default, in-range), `patch`, or `latest` |
| `--minimum-release-age <minutes>` | Supply-chain cooldown: only offer versions published at least this many minutes ago. Also via [the config file](configuration.md#minimumreleaseage); when neither is set, inup uses the cooldown set in your package manager's config. `0` turns it off |
| `--save-exact` | Write exact versions instead of preserving the range prefix (`^`/`~`) |
| `--no-color` | Disable colored output (also respects `NO_COLOR` / `FORCE_COLOR`) |
| `--debug` | Write a verbose debug log to `inup/inup-debug-YYYY-MM-DD.log` in your system temp directory (the exact path is printed when the run starts) |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success (with `--check`: everything up to date). Quitting the picker with `q` exits 0 too |
| `1` | With `--check`: updates exist, the [release-age cooldown](configuration.md#minimumreleaseage) holds back the fix for a known vulnerability, or a vulnerable version without a fix is itself inside the cooldown |
| `2` | Error, including an unknown flag or an invalid flag value, or (with `--check`) a package could not be looked up on the registry or a `package.json`, or a `pnpm-workspace.yaml` that a `catalog:` reference needs, could not be read — this wins over `1` |
| `130` | Cancelled with Ctrl+C |
| `143` | Stopped with `SIGTERM` |

## Headless by default in pipelines

When stdin or stdout isn't a TTY or `$CI` is set (to anything but `false` or `0`), inup never opens the interactive UI — it prints a report instead, so it can't hang a pipeline. `inup | cat` gives a plain line-based report; `--json` gives the structured document, and `--agent` a short one for AI agents.

See [CI & scripting](ci.md) for the JSON schema and `--apply` semantics, and [Configuration](configuration.md) for the config file that all modes honor.

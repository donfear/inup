<p align="center">
  <img src="docs/brand/inup-logo.webp" alt="inup logo" width="170">
</p>

# inup

**Dependency updates. Your call.**

[![npm version](https://img.shields.io/npm/v/inup?logo=npm&logoColor=%23CB3837&style=for-the-badge&color=crimson)](https://www.npmjs.com/package/inup)
[![Downloads](https://img.shields.io/npm/dm/inup?style=for-the-badge&color=646CFF&logoColor=white)](https://www.npmjs.com/package/inup)
[![CI](https://img.shields.io/github/actions/workflow/status/donfear/inup/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/donfear/inup/actions/workflows/ci.yml)

See what's outdated, read what changed, and pick what to upgrade. Works with **npm, pnpm, Yarn, and Bun**, and stays fast on big monorepos ([benchmarks](#speed)).

Run this in your project:

```bash
npx inup
```

Requires Node.js 22.19+. No configuration needed.

![inup terminal picker showing dependency versions and upgrade selections](docs/demo/interactive-upgrade.gif)

## Why inup

| | inup | npm-check-updates | taze |
| --- | :-: | :-: | :-: |
| Interactive picker | ✓ | ✓ | ✓ |
| Monorepos and workspaces | ✓ | ✓ | ✓ |
| Release-age cooldown | ✓ | ✓ | ✓ |
| Each package's changelog, inside the picker | ✓ | | |
| Vulnerability audit, with the versions that fix it | ✓ | | |
| A scheduled update PR from a GitHub Action | ✓ | | |

<sub>Other tools' features as their READMEs describe them, October 2026.</sub>

## Pick your updates

Move with `↑` / `↓`, select with `Space`, and press `Enter` to apply. Your dependency files stay untouched until you confirm. Then inup writes the selected versions and runs your package manager's install to update the lockfile.

| Want to… | Press |
| --- | --- |
| Find a package | `/` |
| Read its changelog | `i` |
| Check known vulnerabilities and available fixes | `s` |
| Select updates within your existing version ranges | `m` |
| Choose an in-range update or the latest version | `←` / `→` |

Review the diff and run your tests after upgrading.

<details>
<summary>All keyboard shortcuts</summary>

<!-- KEYS:START -->
| Key | Action |
|-----|--------|
| `↑ / k` | Move up |
| `↓ / j` | Move down |
| `g / Home` | Jump to the first package |
| `G / End` | Jump to the last package |
| `PgUp` | Move up one page |
| `PgDn` | Move down one page |
| `←` | Cycle selection left (latest → range → none) |
| `→` | Cycle selection right (none → range → latest) |
| `Space` | Toggle the current package on/off |
| `m` | Select all minor/patch updates, except peers and patched packages |
| `l` | Select all latest updates (including major), except peers and patched packages |
| `u` | Unselect all packages |
| `Enter` | Confirm selection and upgrade |
| `/` | Search packages by name |
| `d` | Toggle devDependencies |
| `p` | Toggle peerDependencies |
| `o` | Toggle optionalDependencies |
| `s` | Run the vulnerability audit |
| `v` | Show only vulnerable packages |
| `c` | Show packages held back by the release-age cooldown |
| `Esc` | Clear the active search filter |
| `i` | View package details and changelog |
| `t` | Change the color theme |
| `?` | Show this help |
| `!` | Show the performance/debug panel |
| `q` | Quit without changes |
<!-- KEYS:END -->

</details>

## One project or a whole monorepo

inup detects your package manager and finds dependencies across workspaces. Private registries come from your `.npmrc`, `.yarnrc.yml`, `.yarnrc`, `pnpm-workspace.yaml` or `bunfig.toml`. pnpm catalog entries are updated in `pnpm-workspace.yaml`.

Only after a few packages? Name them: `npx inup react "eslint-*"`, or for every run with [`only`](docs/guide/configuration.md#only) in the config file. Global tools too: `npx inup -g` upgrades what you installed with `npm install -g` (or pnpm and Bun with `--package-manager`). Need to leave a package alone? Run `npx inup --ignore "react,react-dom"`, or save your rules in [the config file](docs/guide/configuration.md).

## Keep only the upgrades your tests pass

```bash
npx inup --verify "npm test"
```

After you upgrade, inup runs your tests. If they fail, it puts everything back and tries one package at a time, so you keep every upgrade that passes and nothing that breaks. Add `"verify": "npm test"` to [the config file](docs/guide/configuration.md#verify) to check every upgrade, in the picker, with `--apply` and in the GitHub Action.

## Let your AI agent do it

Coding agents guess version numbers and miss workspaces. Give yours inup instead:

```bash
npx skills add donfear/inup                         # Cursor, Codex, Copilot, Gemini CLI and more
/plugin install inup --marketplace donfear/inup     # in Claude Code
```

Then ask: "Fix the vulnerable packages" or "Move us to Vite 8". The agent runs `inup --agent`, a report made for it: short even in a big monorepo, vulnerable packages first, with the commands to run next. `--changelog` adds the release notes it needs before a breaking update. [How it works](docs/guide/agents.md)

<!-- BENCHMARK:START -->
## Speed

On a first run, inup lists outdated dependencies up to 9× faster than npm-check-updates and up to 2× faster than taze on these repositories.

How long each tool takes, on public repositories pinned to a commit, to list every outdated dependency and to open its picker with every update loaded. Lower is better.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/benchmark/speed-dark.svg">
  <img alt="First-run times in seconds. expressjs/express: inup 0.23 s, npm-check-updates 0.46 s, taze 0.31 s, syncpack 0.32 s, npm-check 0.75 s, npm outdated 0.60 s; vuejs/core: inup 0.48 s, npm-check-updates 1.93 s, taze 0.68 s, syncpack 1.01 s, pnpm outdated 0.83 s; TanStack/query: inup 0.79 s, npm-check-updates 7.45 s, taze 2.18 s, syncpack 2.80 s, pnpm outdated 2.79 s; vendurehq/vendure: inup 0.99 s, npm-check-updates 2.51 s, taze 2.45 s, syncpack 3.20 s, bun outdated 1.05 s; backstage/backstage: inup 1.21 s, npm-check-updates 8.60 s, taze 2.18 s, syncpack 3.26 s" src="docs/benchmark/speed-light.svg">
</picture>

<details>
<summary>All timings</summary>

### Listing outdated dependencies

Each tool prints every outdated dependency and exits.

| First run | [expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8)<br><sub>1 package.json · 44 dependencies</sub> | [vuejs/core](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395)<br><sub>22 package.json files · 69 dependencies</sub> | [TanStack/query](https://github.com/TanStack/query/tree/ce77be5e15c695df9d4d9122caf9256d334433ba)<br><sub>105 package.json files · 190 dependencies</sub> | [vendurehq/vendure](https://github.com/vendurehq/vendure/tree/1dcaf0ee504675f3462d6302c23ff9f16beb2773)<br><sub>54 package.json files · 323 dependencies</sub> | [backstage/backstage](https://github.com/backstage/backstage/tree/76b0c7a48ef737b1a46342c29269827715d70684)<br><sub>269 package.json files · 591 dependencies</sub> |
| :-- | --: | --: | --: | --: | --: |
| inup | **0.23 s** | **0.48 s** | **0.79 s** | **0.99 s** | **1.21 s** |
| npm-check-updates | 0.46 s | 1.93 s | 7.45 s | 2.51 s | 8.60 s |
| taze | 0.31 s | 0.68 s | 2.18 s | 2.45 s | 2.18 s |
| syncpack | 0.32 s | 1.01 s | 2.80 s | 3.20 s | 3.26 s |
| npm-check | 0.75 s | — | — | — | — |
| npm / pnpm / bun outdated | 0.60 s | 0.83 s | 2.79 s | 1.05 s | — |

| Repeat run | [expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8) | [vuejs/core](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) | [TanStack/query](https://github.com/TanStack/query/tree/ce77be5e15c695df9d4d9122caf9256d334433ba) | [vendurehq/vendure](https://github.com/vendurehq/vendure/tree/1dcaf0ee504675f3462d6302c23ff9f16beb2773) | [backstage/backstage](https://github.com/backstage/backstage/tree/76b0c7a48ef737b1a46342c29269827715d70684) |
| :-- | --: | --: | --: | --: | --: |
| inup | 0.13 s | 0.17 s | 0.37 s | 0.40 s | 0.78 s |
| npm-check-updates | 0.47 s | 1.89 s | 7.60 s | 2.48 s | 8.75 s |
| taze | 0.06 s | 0.13 s | **0.36 s** | 0.48 s | 0.71 s |
| syncpack | **0.03 s** | **0.11 s** | 0.37 s | 0.51 s | **0.44 s** |
| npm-check | 0.76 s | — | — | — | — |
| npm / pnpm / bun outdated | 0.46 s | 0.11 s | 3.62 s | **0.07 s** | — |

### Opening the picker

Each tool's interactive list of updates, timed until every update is loaded.

| First run | [expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8) | [vuejs/core](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) | [TanStack/query](https://github.com/TanStack/query/tree/ce77be5e15c695df9d4d9122caf9256d334433ba) | [vendurehq/vendure](https://github.com/vendurehq/vendure/tree/1dcaf0ee504675f3462d6302c23ff9f16beb2773) | [backstage/backstage](https://github.com/backstage/backstage/tree/76b0c7a48ef737b1a46342c29269827715d70684) |
| :-- | --: | --: | --: | --: | --: |
| inup | **0.29 s** | **0.51 s** | **0.89 s** | 1.04 s | **1.40 s** |
| npm-check-updates | 0.48 s | — | — | — | — |
| taze | 0.34 s | 0.72 s | 3.22 s | 2.04 s | 3.28 s |
| syncpack | 0.34 s | 0.94 s | 2.52 s | 2.97 s | 3.16 s |
| npm-check | 0.74 s | — | — | — | — |
| pnpm / bun update -i / yarn upgrade-interactive | — | 0.85 s | 2.79 s | **1.01 s** | 7.64 s |

| Repeat run | [expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8) | [vuejs/core](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) | [TanStack/query](https://github.com/TanStack/query/tree/ce77be5e15c695df9d4d9122caf9256d334433ba) | [vendurehq/vendure](https://github.com/vendurehq/vendure/tree/1dcaf0ee504675f3462d6302c23ff9f16beb2773) | [backstage/backstage](https://github.com/backstage/backstage/tree/76b0c7a48ef737b1a46342c29269827715d70684) |
| :-- | --: | --: | --: | --: | --: |
| inup | 0.20 s | 0.25 s | 0.53 s | 0.54 s | 0.99 s |
| npm-check-updates | 0.47 s | — | — | — | — |
| taze | **0.09 s** | 0.15 s | **0.42 s** | **0.47 s** | **0.81 s** |
| syncpack | 0.33 s | 0.98 s | 2.56 s | 2.98 s | 3.12 s |
| npm-check | 0.76 s | — | — | — | — |
| pnpm / bun update -i / yarn upgrade-interactive | — | **0.13 s** | 3.47 s | 0.93 s | 2.66 s |

<sub>First run: every cache the tool keeps is emptied before each run. Repeat run: caches kept. Median of 10 runs per tool on GitHub Actions ubuntu24 20261129.29.1, 4 CPUs, Node v24.22.3, 30 Dec 2026; listing timed with [hyperfine](https://github.com/sharkdp/hyperfine) 1.20.0. Pickers run in a 160×50 terminal and count as loaded at the last thing they draw or write to their cache before 5 s of quiet, so rows fetched off screen count too. inup runs with `--no-audit`: the other tools don't check for vulnerabilities, so it skips its check too. inup runs on its native (Rust) core, built from the same commit. Fastest in **bold**.</sub>

</details>

[How it's measured, tool versions and exact commands](docs/guide/benchmarks.md)
<!-- BENCHMARK:END -->

## Let a release age before you take it

A version published an hour ago is the one most likely to be a compromised release nobody has caught yet. Give releases a cooldown and inup stops offering anything younger — in the picker, in reports, and in `--apply`:

```bash
npx inup --minimum-release-age 10080   # nothing published in the last 7 days
```

Already have one set in pnpm, Yarn, npm or Bun? inup [picks it up](docs/guide/configuration.md#minimumreleaseage), so it never offers a version your install would refuse. Otherwise keep it in [the config file](docs/guide/configuration.md) as `minimumReleaseAge` (minutes, the same name and unit pnpm uses), with `minimumReleaseAgeExclude` for your own packages.

inup tells you what it held back rather than quietly showing you fewer updates, so a package waiting out its cooldown never looks the same as a package that is up to date. If the version it holds back fixes a known vulnerability, inup says which one it is and how to take it early, and `--check` fails until you do.

Registries that don't publish release times are unaffected — the cooldown only acts on evidence it actually has.

## GitHub Action: one PR, kept up to date

Let inup run on a schedule. It opens a dependency-update pull request and refreshes that same PR on later runs. You review and merge when you're ready.

<details>
<summary>Add the workflow to your repo</summary>

Save this as `.github/workflows/inup.yml`:

```yaml
name: Dependency updates

on:
  schedule:
    - cron: '17 5 * * 1' # Mondays at 05:17 UTC
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  upgrade:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: donfear/inup@v1
        with:
          target: minor
```

In your repo's **Settings → Actions → General → Workflow permissions**, enable **Allow GitHub Actions to create and approve pull requests**.

`minor` stays within existing version ranges, following each range's operator: `^0.2.3` stays on `0.2.x` and `~1.2.3` on `1.2.x`. An exact version moves as far as `^` would, and stays exact ([full rule](docs/guide/ci.md#--apply)). Use `patch` for patch updates only, or `latest` to include major upgrades.

If you need the PR to trigger CI, pass a personal access token through the action's `token` input. See the [Action guide](docs/guide/github-action.md) for all inputs and outputs.

</details>

## Native core

inup fetches and parses registry data with a native core written in Rust: on large projects it uses about half the CPU and a quarter less memory, and the list stays responsive while packages load. It's on by default.

The core for your platform (about 1.5 MB) is installed together with inup, so the first run already uses it, with `npx inup` and in CI too. inup checks it against the hash built into your copy of inup before every load: a core that doesn't match is never loaded, whichever registry served it. If your install left it out, as `--omit=optional` does, the first interactive run downloads and caches it, and later runs use that one. Scripted runs (`--json`, `--check`, `--apply`, CI) never download it themselves, so they finish without waiting on it. Supported on macOS, Linux and Windows (x64 and arm64). If it can't be used, inup quietly falls back to the standard core.

```bash
npx inup --no-native  # standard core for this run
npx inup --native     # native core, downloading it even in a scripted run if it is missing
```

To turn it off for a project, add `"native": false` to [the config file](docs/guide/configuration.md#native).

## Using it in scripts?

```bash
npx inup --check  # Exit 1 if updates exist; don't change files
npx inup --json   # Print a JSON report; don't change files
npx inup --agent  # Print a short report for an AI agent; don't change files
npx inup --apply  # Apply in-range updates and run install
npx inup --apply --verify "npm test"  # Keep only the upgrades your tests pass with
```

[CLI reference](docs/guide/cli.md) · [CI guide](docs/guide/ci.md) · [Troubleshooting](docs/guide/faq.md)

---

No telemetry or tracking. inup contacts your package registry for metadata and security advisories, npm for download counts, and GitHub for release notes.

[Documentation](docs/guide/README.md) · [Changelog](CHANGELOG.md) · [Report a bug](https://github.com/donfear/inup/issues) · [MIT license](LICENSE)

<details>
<summary>Tests and coverage</summary>

<!-- TEST-BADGES:START -->
[![Tests](https://img.shields.io/badge/tests-6590_passing-brightgreen?style=for-the-badge&logo=vitest&logoColor=white)](https://github.com/donfear/inup/actions/workflows/ci.yml)
[![Coverage](https://img.shields.io/badge/coverage-100%25-brightgreen?style=for-the-badge)](https://github.com/donfear/inup/actions/workflows/ci.yml)
<!-- TEST-BADGES:END -->

</details>

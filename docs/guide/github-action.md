# GitHub Action

Automate dependency upgrades for your GitHub repo: run inup on a schedule and get **one rolling pull request** with safe upgrades applied. Re-runs update the same PR instead of opening new ones.

Add this workflow to **your** repo:

```yaml
# .github/workflows/inup.yml
name: inup
on:
  schedule:
    - cron: '17 5 * * *' # daily around 05:17 UTC
  workflow_dispatch: {}

permissions:
  contents: write
  pull-requests: write

jobs:
  upgrade:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: donfear/inup@v1
        with:
          target: minor # minor (default) | patch | latest
```

That's it. Also enable Settings → Actions → General → **Workflow permissions** → **"Allow GitHub Actions to create and approve pull requests"** so the action can open the PR.

> Scheduled workflows are not real-time timers: GitHub documents that `schedule` runs can be delayed during busy periods, and the start of each hour is especially busy. Schedule earlier than you need and avoid `:00` cron minutes.

## What the action creates

When inup finds applicable upgrades, the workflow commits the changed manifest/lockfile and opens or updates one pull request. The lockfile is updated by your package manager, so it must be on the runner: npm, yarn and pnpm are (yarn and pnpm through Corepack); for bun, add `oven-sh/setup-bun` before the inup step. If the install can't run, the job fails instead of opening a PR with an out-of-date lockfile.

The PR body starts with a summary line. Its numbers are those of [`summary`](json-schema.md) in the `--json` report, so they count every place that declares a package. Then come:

- **Applied in this PR**: each upgrade with the version that is written, and a mark on those that are major by their number. With `target: latest` these are in the PR too.
- **Updates**: a table of everything outdated, with the newest small update, which is as far as inup goes [by default](ci.md#--apply), the latest version, what this PR writes, and whether that fixes a known vulnerability.
- **Security**: each advisory, and whether this PR clears it. That takes the version that is installed after the upgrade: when `overrides` or `resolutions` keep a vulnerable one, the PR says so and doesn't call it fixed. When inup can't tell which version is installed, the PR says that only the declared one was raised.
- **Bigger updates than inup makes by default**: what exists and is not in this PR. For `^1.2.3`, `>=1.2.3` and `1.2.3` alike that is a new major version.

A package that several `package.json` files declare is one entry with all their ranges, as long as they go to the same version. If one of those ranges is vulnerable, the entry says so.

GitHub takes at most 65,536 characters. When the text would be longer, each list ends early and says how many more there are. The vulnerable packages come first, then the majors.

Peer ranges (`peerDependencies`) are never rewritten, so publishing from the upgraded branch can't quietly narrow the host versions your package supports. Outdated peer ranges still appear in the table, never marked as applied. The one exception is a pnpm catalog entry that is a peer range in one package and a regular dependency in another: it is upgraded, and a warning in the log of the workflow run names the packages whose peer range moved.

Packages with a pnpm patch pinned to a version (`patchedDependencies: { next@16.3.5: … }`) are never upgraded automatically. pnpm refuses to install when a patch no longer matches any package, so the bump would fail the whole run. They are listed in a **Held by pnpm patch** table in the PR body; upgrade them by hand and re-create the patch with `pnpm patch`. Patches keyed by name only (`next`), or by a range that still covers the new version, don't hold anything back.

If your config file sets [`verify`](configuration.md#verify), for example to `npm test`, the PR keeps only the upgrades that command passes with and lists the others in a **Reverted** table. The command also runs before upgrading, so install your dependencies in a step before inup's.

Catalog-sourced upgrades (pnpm `catalog:` deps) are applied to `pnpm-workspace.yaml` and marked with the name of their catalog in the PR body so reviewers know which file the diff touches.

With a release-age cooldown on, the PR body also gets a **Held by release-age cooldown** table listing versions that exist but were deliberately not applied, and how old each one is. A cooldown that skipped silently would read to a reviewer as "nothing newer available" — the opposite of what the control means.

A known vulnerability whose fix is still held back comes first in the PR body, with the version, what it fixes and what to add to your exclusions to take it now. So does an installed version that is itself inside the cooldown, has a known vulnerability and no fix yet. A run with nothing else to upgrade opens no pull request, so the run itself gets a warning annotation as well.

If the registry returns no publish times, the cooldown cannot act at all — it fails open, so every version stays eligible. The PR body carries a prominent warning in that case rather than letting an inert guard look like a satisfied one.

Other known vulnerabilities that this PR can't fix, because no version does or because `ignoreMajor` holds the fix back, are in a **Known vulnerabilities without an upgrade** table.

If a registry can't answer the request for security advisories, the PR body names its packages in a warning, and their **Security** column says `not checked`. A dash there means that no vulnerability is known.

Packages that couldn't be looked up, often because a registry token is missing or has expired, and `package.json` files that couldn't be read are named in warnings at the top. Packages that your config ignores are named at the end. This needs a PR to be in: when a run has nothing to upgrade, look at its log.

Names, versions and advisory titles come from registries, so the PR body shows them as code. They can't add links, mention anybody or change how the text looks. The only links to advisories are those to `github.com/advisories`.

## Commit as you, not the bot

By default the upgrade commit is authored by `github-actions[bot]`. To attribute it to **you**, store your name/email as repo secrets and pass `committer`/`author`:

```yaml
      - uses: donfear/inup@v1
        with:
          committer: ${{ secrets.GH_USERNAME }} <${{ secrets.GH_EMAIL }}>
          author: ${{ secrets.GH_USERNAME }} <${{ secrets.GH_EMAIL }}>
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `target` | `minor` | How far to bump: `minor` ([in-range](ci.md#--apply)), `patch`, or `latest` (includes majors) |
| `minimum-release-age` | _(from your config)_ | Supply-chain cooldown in minutes: only upgrade to versions published at least this long ago (`10080` = 7 days). Empty uses the one in your inup config or your [package manager's](configuration.md#minimumreleaseage), if any; `0` turns it off |
| `directory` | `.` | Directory to run in |
| `package-manager` | _(auto)_ | Force `npm`/`yarn`/`pnpm`/`bun`; empty auto-detects from the lockfile |
| `node-version` | `22` | Node.js version for the run (minimum `22.19`) |
| `inup-version` | `latest` | inup version to run (pin for reproducible runs) |
| `pr-branch` | `inup/dependency-upgrades` | Branch for the rolling PR |
| `pr-title` | `chore(deps): dependency upgrades` | PR title |
| `commit-message` | `chore(deps): upgrade dependencies via inup` | Commit message |
| `base` | _(default branch)_ | Base branch the PR targets |
| `labels` | `dependencies` | Labels to apply to the PR |
| `token` | `${{ github.token }}` | Token to push + open the PR. Pass a PAT to also trigger CI on the PR |
| `committer` | `github-actions[bot]` | Commit committer, as `Name <email>` |
| `author` | _(triggering user)_ | Commit author, as `Name <email>` |

## Outputs

| Output | Description |
| --- | --- |
| `outdated` | Number of outdated packages |
| `vulnerable` | How many dependencies have a known vulnerability, with an upgrade or without one. Empty when none of them could be checked, so test for `== '0'` if a step needs to know that there are none |
| `pull-request-number` | Number of the created or updated PR, empty if nothing changed |

`@v1` floats to the latest `1.x` release; pin to a specific version or a SHA for reproducible runs. The action honors your [config file](configuration.md) (`ignore`, `only`, `exclude`, `scanDirs`, `verify`).

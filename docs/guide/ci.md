# CI & scripting

Run inup non-interactively to gate builds on outdated or vulnerable dependencies, generate a machine-readable dependency report, or auto-apply safe upgrades.

inup runs headless automatically when stdin or stdout isn't a TTY or `$CI` is set, so it never hangs in a pipeline waiting on the interactive UI. Both `--json` and `--check` are **read-only** — they report, they never edit `package.json` or install.

```bash
inup --check                 # exit 1 if anything is outdated, or a security fix is held back → fails the build
inup --json | jq             # structured drift report for dashboards/bots
inup | cat                   # plain line-based report when piped to a log
inup --apply                 # write safe in-range bumps + install (non-interactive)
inup --apply --target latest # include major bumps; --json to also emit the report
```

## `--apply`

Unlike `--json` and `--check`, **`--apply` writes**: it bumps `package.json` and runs your package manager's install to update the lockfile.

- `--target minor` (default) applies only **in-range** updates and leaves breaking ones for you to review
- `--target patch` stays within the current `major.minor` line, and within the in-range target
- `--target latest` includes majors

The in-range target (the `range` field of the JSON report, the TUI's range column) follows each specifier's operator:

| Declared | In-range target |
| --- | --- |
| `^1.2.3` | newest `1.x.x` |
| `^0.2.3` | newest `0.2.x` — under `0.x` a new minor is breaking |
| `^0.0.3` | none — nothing newer is in range |
| `~1.2.3` | newest `1.2.x` |
| `~0.0.3` | newest `0.0.x` — the range allows it, although any of them may break |
| `1.2.3`, `=1.2.3`, `>=1.2.3` | as for `^`: newest `1.x.x`, for `0.2.3` newest `0.2.x`, for `0.0.3` none |

So an exact version stays exact and moves as far as `^` would take it. Anything newer than that target is still reported as the latest update (`hasMajorUpdate` in the JSON report) and left for you to review — or applied with `--target latest`.

`--apply` never rewrites `peerDependencies`, at any target. A peer range says which versions of the host your package supports, and raising its floor would quietly drop support for everything below it. Outdated peer ranges still show up in the report so you can widen them yourself.

There is one exception: a pnpm catalog entry that one package uses as a peer range (`"react": "catalog:"` under `peerDependencies`) and another as a regular dependency. It is one version for both, so `--apply` upgrades it, and a warning on stderr names the packages whose peer range moved with it. To keep such a range, write it in that `package.json` instead of `catalog:`. An entry that is only ever used as a peer range is left alone.

With pnpm, `--apply` also skips a package whose patch in `patchedDependencies` is pinned to a version the upgrade would leave (`next@16.3.5`). pnpm refuses to install with an unused patch, so the upgrade is left to you: bump the package and re-create the patch with `pnpm patch`. The skipped packages are named in a warning on stderr and carry `heldByPatch` in the `--json` report. In the picker such a package has a `[PATCH]` badge (press `i` for the patch it is tied to), and `m` and `l` skip it; you can still select it by hand.

With `--verify "npm test"`, or [`verify`](configuration.md#verify) in the config file, `--apply` keeps only the upgrades the command passes with and puts the rest back. An upgrade that can't even be installed is put back the same way. In the `--json` report, each upgrade it put back carries `revertedByVerify` with the command, and `installFailed: true` when it was the install that failed.

It honors [the config file](configuration.md) exactly as the report does — a package the config excludes is never written. With `--apply --json`, the install output goes to stderr so stdout stays pure JSON.

The install runs once in each project that changed, with [that project's package manager](faq.md#how-does-inup-know-which-package-manager-to-use):

- A member of a workspace is installed at the workspace root, also when the workspace lists it by a link. A lockfile left in the member's own folder changes nothing. When several workspaces list it, each is installed.
- What the lockfile of a workspace names is installed at its root as well, whatever the patterns in `workspaces` or `pnpm-workspace.yaml` seem to say: a folder that is a dependency (`file:` or `portal:`), or one that Bun 1.3 keeps as a member although a `!` pattern excludes it.
- A project that no workspace lists is installed in its own folder, also when it lies inside a workspace, such as `examples/demo`. Yarn 1 ignores `!` in `workspaces`, so there an excluded package is installed at the workspace root, and in its own folder too when that has a lockfile.
- A project inside a workspace that doesn't list it, whose lockfile doesn't name it, and with neither a lockfile nor a `node_modules` folder of its own, was never installed: a template or a fixture. inup writes the new versions there but runs no install, so it adds no files to your repository. The same goes for the packages of a workspace within the workspace that has no lockfile. One line names those projects, and the `--json` report has them in [`notInstalled`](json-schema.md#notinstalled). To leave their versions alone too, add them to [`exclude`](configuration.md#exclude); to have one installed, start inup in its folder.
- `yarn.lock` of Yarn 1 and `bun.lockb` don't name the projects of a workspace. There inup goes by the links that the package manager made in the root's `node_modules`. Where they don't show a project either, it isn't installed, and inup says that the workspace doesn't seem to list it (`membershipUnknown` in `notInstalled`): if it is part of the workspace after all, run the install at the root.
- Yarn 2 and newer refuse to install a project inside another one unless it is a member of its workspace or has a `yarn.lock` of its own. inup writes the new versions, skips the install and says so, in `notInstalled` too, also when it is started in that folder. An empty `yarn.lock` there is enough to have it installed.

If an install fails or the package manager isn't installed, `--apply` exits `2` and names each directory with the command to run there. The version bumps stay written.

When there is nothing it can write, `--apply` prints the report and says what keeps each package as it is: the `--target`, a peer range or a pnpm patch.

## Which versions are offered

The highest version number in a registry is not always the one meant for you: react-native has a 1000.0.0 that was published by accident, and a beta of the next line can be tagged `next`. So for both targets, in the picker and in every report:

- **Nothing above the registry's `latest` tag.** That tag is the version `npm install <name>` gives you. If the version you use is above it already, it stays, and any newer one is offered. Where the registry has no such tag, or one on a version that doesn't exist, the highest version number counts.
- **No deprecated version while another one fits.** When every newer version is deprecated, and yours too, they are offered, with the message.
- **Prereleases only to a prerelease, and only of the same `major.minor.patch` and channel.** `2.0.0-beta.1` goes to `2.0.0-beta.2` and `2.0.0-rc.1`, not to `2.0.0-canary.5` or `3.0.0-beta.1`. `--target latest` takes the stable version once there is a newer one. Until then it goes to the version the `latest` tag is on, when that is a later prerelease, also one of another version or channel: `@mui/lab` has only betas, and its author calls 9.0.0-beta.11 the latest. A stable version never goes to a prerelease, whatever the tag says. Two builds that differ in a commit hash (`0.0.0-canary-1620f7b9-20261111`) or in the number of a pull request have no order that a version number could tell, so inup never takes one for an update of the other.

What is left out this way is listed under "Not offered" with the reason, `--json` has it in [`notOffered`](json-schema.md#notoffered), and the picker in the details of the package (`i`): the newest version above the tag, the deprecated version that an update would have been, a prerelease that the tag is on, or the newest one when a package has nothing else, and the newest prerelease of your version from another channel, such as `1.0.0-rc.1` for a project on `1.0.0-preview.2`. If nothing on offer fixes a known vulnerability, inup looks at every other newer stable version, and names the lowest one with the fix and why it isn't on offer: in your range if there is one, deprecated if there is no other. Taking it is your decision. `--apply` says it on stderr, or in its report on stdout when it has nothing to write. The GitHub Action's pull request lists what is left out as well, and names the version with the fix.

About these you read nothing: builds that differ from yours in a commit hash or in the number of a pull request, because nobody can tell whether they are newer; other prereleases of another `major.minor.patch`; and a version above the tag that is deprecated as well, unless it is the one that fixes a vulnerability.

The [release-age cooldown](configuration.md#minimumreleaseage) comes on top: while the version the tag is on is too new, the newest older one is offered, never a newer one.

## pnpm catalogs work in every mode

Dependencies declared as `catalog:` / `catalog:<name>` are resolved from `pnpm-workspace.yaml`; `--apply` writes the new range back into that file (comments and formatting preserved), and in `--json` output such entries carry a `"catalog"` field with their `packageJsonPath` pointing at `pnpm-workspace.yaml`.

When that file can't be used (broken YAML, no read permission, the default catalog defined twice) and a `package.json` refers to a catalog, the file is listed in [`unreadable`](json-schema.md#unreadablemanifest) and `--check` exits `2`. A reference to an entry that isn't there is listed in [`skipped`](json-schema.md#skipped).

## The JSON report

Each reported package carries its health signals:

- `deprecated` — the npm deprecation message, if any
- `enginesNode` — the package's declared `engines.node`
- `vulnerability` — known advisories on the version that entry declares, from the same bulk advisory endpoint `npm audit` uses, on the registry that serves each package (a package declared at two versions in a monorepo is checked at both). When the connection for this request is lost, or the registry answers with status 500 or higher, inup asks once more before it says that the packages could not be checked. It waits half a second first, or as long as a `503` asks with `Retry-After`. Both tries share the 10 seconds that an answer has to begin

Every advisory is **cross-referenced against the upgrade targets**, so you know whether the upgrade actually fixes it:

- `vulnerability.advisories[].fixedByRange` / `fixedByLatest` — is this advisory gone in the in-range / latest target?
- `vulnerability.fixedByRange` / `fixedByLatest` — is the target free of **every** known advisory, its own included?

inup asks the registry about those versions too, so an upgrade that fixes one vulnerability and brings another isn't called a fix. This takes one more request per registry, only when something is vulnerable, and a second one about the remaining versions when none of these is a fix. If it fails, `fixUnknown: true` says that a `false` may mean unknown.

With a [release-age cooldown](configuration.md#minimumreleaseage), the version that fixes an advisory may still be held back. inup doesn't apply it, but it never passes over it either: `vulnerability.heldFix` has the version and what to change to get it now, and `--check` exits `1` even when there is nothing else to upgrade. `--json` and `--apply` say it on stderr as well; an `--apply` with nothing to write has it in its report on stdout. A vulnerability that no version fixes, or whose fix [`ignoreMajor`](configuration.md#ignoremajor) rules out, held back or not, or that only [a version inup doesn't offer](#which-versions-are-offered) fixes, is shown in the report but doesn't fail the check, because no upgrade on offer would make it pass. The exception is a vulnerable version that is itself inside the cooldown: that may be a bad release, and an older version may be safe, so it does fail the check.

A vulnerable package with nothing to upgrade to isn't in `outdated`. It is in [`vulnerableWithoutUpdate`](json-schema.md#vulnerablewithoutupdate), with the `reason`, and with `installedInCooldown` when the vulnerable version is itself inside the cooldown. To fail a build on every known vulnerability, whether it can be fixed or not:

```bash
inup --json | jq -e '.summary | .vulnerable == 0 and .auditFailed == 0' > /dev/null
```

`summary.vulnerable` counts every dependency with a known vulnerability, with an upgrade or without one. It is `null` when nothing could be checked, and `auditFailed` counts the packages that a registry didn't answer about; `unaudited` names them. The payload carries a `schemaVersion` so scripts and agents can pin to a known shape.

## Output hygiene

With `--json`, stdout carries **only** the JSON document; all progress and warnings go to stderr.

| Exit code | Meaning |
| --- | --- |
| `0` | Nothing to update among what was checked. What was left out is named, see below |
| `1` | Updates exist, the cooldown holds back a security fix, or a vulnerable version without a fix is itself inside the cooldown (`--check`) |
| `2` | Error, including an unknown flag or an invalid flag value, or a registry lookup failed or a `package.json`, or a `pnpm-workspace.yaml` that a `catalog:` reference needs, could not be read (`--check`) |
| `130` / `143` | Cancelled (Ctrl+C / `SIGTERM`) |

A package inup could not look up — registry down, token expired, or not published — is never counted as up to date. It is listed in the report's [`failed`](json-schema.md#failedlookup) array, named in a warning on stderr, and makes `--check` exit `2` even when updates also exist, since the check could not be completed.

The same goes for a `package.json` that can't be read, because of a stray comma for example: it is in the report's [`unreadable`](json-schema.md#unreadablemanifest) array and in a warning on stderr, and `--check` exits `2`. If a file is broken on purpose, such as a test fixture, add its folder to [`exclude`](configuration.md#exclude) in the config file. When it is the `package.json` of the directory inup runs in, every run stops with exit code `2`.

Two things are named without failing `--check`, because both are often there on purpose: a range that is not a single version, such as `1.x`, and a `catalog:` reference without an entry ([`skipped`](json-schema.md#skipped)), and a folder that can't be opened ([`unreadableFolders`](json-schema.md#unreadablefolder)). inup doesn't call a run with any of them up to date, a range under `peerDependencies` aside.

For scheduled upgrades with a rolling pull request, use the [GitHub Action](github-action.md).

# Changelog

All notable changes to [`inup`](https://www.npmjs.com/package/inup), written
for people using the CLI. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.9.4] - 2026-12-31

### Changed

- The native core is now installed together with inup, as an optional dependency for your platform (about 1.5 MB to download, 3 MB on disk). So the first run already uses it, also with `npx inup` and in CI. Before, inup downloaded it when you first opened the picker, and scripted runs on a new machine never had it. On a machine with 2 CPUs and a fast connection, a first `--json` run of two large projects took less than half as long; on a home connection there was almost no difference. If the install leaves it out (`--omit=optional`), inup works as before. Yarn stops the install when your registry mirror does not have the package. If you exempt `inup` from a release-age cooldown of your package manager, exempt `inup-*` too. `--no-native` or `"native": false` still turns the core off. ([guide](docs/guide/configuration.md#native))
- A scripted run (`--json`, `--agent`, `--check`, `--apply`) on a computer where inup has not yet learned how fast the network is, as every CI run is, starts with 8 lookups at once instead of 4 when the packages, 30 or more, come from npm's public registry. On a home connection such a run was about 6 to 20 % faster on expressjs/express and vuejs/core; larger projects showed no measurable gain. The picker, and a project whose npm config names another registry, for any scope, begin with 4 as before.
- Running inup again is faster in big projects whose packages come from npm's public registry: it no longer looks up fewer at once when most answers are "not changed". On a home connection a repeated `--json` run on backstage/backstage took 1.3 s instead of 1.5 s.

### Fixed

- With Bun older than 1.2 as the runtime and the native core loaded, inup printed nothing and ended with exit code 0, so `--check` looked like "up to date". It now uses the standard core there.
- One lost connection no longer ends a run with "vulnerabilities could not be checked". When the security check gets no answer because the connection failed, or the registry answers with a server error (500 or higher), inup now asks once more, after half a second or as long as a `503` asks with `Retry-After`. A registry that stays silent for 10 seconds, refuses the request or sends an unreadable answer is not asked again, and the security check still gives up after 10 seconds without an answer.
- A registry that refused the security check with a compressed answer was reported as `terminated`. It is now reported with its HTTP status.
- Arrow keys that arrive together, as after a connection stuttered or while the terminal was still busy with the last screen, are now drawn once instead of one screen for each. In a window of 120 × 40, 60 of them sent 680 kB to the terminal and now send 23 kB, so the list stops sooner after you let go of the key. A single key is drawn as fast as before.
- A project that you check often no longer has a slow run every two weeks. inup threw out a cached package 14 days after downloading it, even when the registry had just confirmed it, so many were downloaded again at once. Now a package stays cached as long as you check it at least once a week. What no run has used for 14 days still goes.

inup no longer says that everything is up to date about something it did not check.

- A `pnpm-workspace.yaml` that can't be used (broken YAML, no read permission, or the default catalog defined twice) used to hide every `catalog:` dependency without a word. It is now named like a `package.json` that can't be read, in `unreadable` of `--json` too, and `--check` exits `2`.
- A range that is not a single version, such as `1.x`, `^1.2` or `^17 || ^18`, is still left as written, and is now named as not checked (under `peerDependencies` only in `--json` and `--agent`). So is a `catalog:` reference that has no entry, which includes the catalogs of Yarn and Bun. `--json` lists them in the new `skipped` array, and `--check` still passes with them.
- A folder that can't be opened is named, in the new `unreadableFolders` array of `--json` too. `--check` still passes.
- A registry or proxy that answers the security check with status `200` and an error in place of the advisories counted as "no known vulnerabilities". Its packages are now reported as not checked.

## [1.9.3] - 2026-12-30

1.9.2 made inup slower than 1.9.1. This release wins nearly all of that back.

### Fixed

- Reports and scripted runs are fast again. On five public projects, timed side by side in two rounds and with the security check on, a repeated `--json` run takes 39 to 78 % less time than with 1.9.2, and between 19 % less and 6 % more than with 1.9.1. The first run in a project takes 27 to 74 % less than with 1.9.2, and 0.02 to 0.19 seconds longer than with 1.9.1, in large part for two checks that 1.9.1 did not have: whether a version is still inside the cooldown of your package manager, and whether an update is vulnerable itself. What inup reports and writes is the same.
- The picker loads faster as well: on four of the five projects 29 to 61 % less time than with 1.9.2 the first time, and 16 to 33 % less after that. The fifth, which has its cooldown switched off, loads as before. Compared with 1.9.1, a repeated start is within 0.06 seconds, and a first one takes up to 0.2 seconds longer.
- With a release-age cooldown, the picker marks vulnerable packages sooner: packages that load while it asks about held-back versions no longer wait for that answer.
- The picker shows its first rows sooner: it draws its first screen after sending its lookups, or after 0.15 seconds if reading the project takes longer, and only then asks for a newer inup.
- A release-age cooldown costs less. 1.9.2 was the first to apply the cooldown of your package manager, and loaded the full metadata of every package for it. From the public npm registry inup now reads the abbreviated metadata, and only for packages that changed within the cooldown the end of the full one, where the publish times are (all of it when they are not there). With a cooldown of 30 days this can download more than before, up to a fifth in our tests. A first run in a big project can still take a second longer with a cooldown than without one, above all on a slow connection. A private registry or a mirror is still asked for the full metadata. What is held back is the same. ([guide](docs/guide/configuration.md#minimumreleaseage))
- A report of a project with a vulnerable package waits less. inup asks the registry a second time there, whether the installed and the newer versions are safe. A first run now sends that request once it has looked those packages up, instead of after the last lookup, and a later run of the same project at the start. This is for `--json`, `--check` and the plain report, on a later run also for `--agent`, and not for `--apply` or the picker. For it, inup keeps the package names and versions it asked about in its cache, never an answer. ([guide](docs/guide/json-schema.md#when-the-advisory-request-fails))
- A project with very many folders takes less work to look through. Started inside a single package of such a big workspace that lists `**`, inup is still much slower than 1.9.1: it reads the whole workspace first, so that the names of your own packages go to no registry. Where two links lead to one folder, such a workspace now takes the same one for its member on every run.
- inup no longer keeps running for up to 30 seconds after its report when the registry's error answer about vulnerabilities never ends, or after you leave the picker before the registry has answered about them.
- A registry that closes a kept connection just as inup asks about vulnerabilities is asked again. Before, the versions inup had asked it about were not checked. This does not apply when a proxy variable such as `HTTPS_PROXY` is set.
- A registry that answers a package lookup with `101 Switching Protocols` no longer ends the run without a report and with exit code 0. The package is reported as one that could not be looked up.

## [1.9.2] - 2026-12-29

### Security

- A dependency on a package of your own workspace, by version (`"@acme/ui": "^1.0.0"`), is no longer replaced by whatever the registry has under that name. inup looked it up like any other, so `--apply` and the picker could write a stranger's newer version over your own package. Now, when your package manager links it, inup leaves it alone and sends the name nowhere. When the range doesn't fit your version, or pnpm isn't told to link, it comes from the registry and a warning says so. The name of a package with `"private": true` is not sent for a version that the package has. pnpm can still install a newer version from the registry for such a range unless `preferWorkspacePackages` is on; `workspace:^` rules it out. ([guide](docs/guide/faq.md#what-about-dependencies-between-the-packages-of-my-workspace))
- One bad line in an `.npmrc` no longer sends the names of private packages to the public registry. A variable that isn't set (often `${NPM_TOKEN}` on a developer's machine), a `tokenHelper` with a variable, a token with broken quotes or a `cafile` that is a folder made inup ignore the whole file, its `@scope:registry` lines included, and look those packages up on registry.npmjs.org. So did a line like `cache=${CI_PROJECT_DIR}/.npm` when inup was started with `npm run` or `npx`. Now the rest of the file counts.
- When your npm config names a registry that inup can't use, the packages it is for are not looked up, and a warning names the file and the reason. That is an address with a variable that isn't set, one that is empty, or one that is no web address, for `registry` as well as for `@scope:registry`. The same goes for a config file that can't be read, or that has a list or a table where the address belongs. Before, inup asked the public registry.
- Started in a package of a workspace, inup uses the `.npmrc` in the workspace root. Before, it missed the registries set there and asked the public one. As in npm, Bun and newer versions of pnpm, that goes only for packages that the workspace lists as its members. pnpm before 11.28, and 12.0 to 12.5, use the root's `.npmrc` in every project below it, so there inup does the same.
- Started as `yarn inup` or from a script with Yarn 1, inup asks the registry that your `.npmrc` names. Yarn passes its own default on to everything it runs, so inup asked registry.yarnpkg.com instead. pnpm 10 and older do that when they can't use a line of your `.npmrc`.
- inup finds the global `npmrc` that npm uses when npm's prefix is not the folder of Node.js, as with Homebrew, when the project's `.npmrc` names it with `globalconfig=`, and when inup is started with `pnpm run` of pnpm 10. Before, it missed the registries set there and asked the public one.
- On Windows, inup reads the `.npmrc` in the folder that `HOME` names, as npm does, also when that is not your user profile. Before, it looked in the profile only, missed the registries, and asked the public one.
- An `_auth` without an address in an `.npmrc` is sent only to the default registry that its own file names, or another file of the same user, and to registry.npmjs.org if none does. A registry that only the project or a variable names doesn't get yours. `npm_config__auth` is sent to the default registry, whichever file names that. Before, every registry without credentials of its own received an `_auth`.
- inup asks the registries that `.yarnrc.yml`, `.yarnrc`, `pnpm-workspace.yaml` and `bunfig.toml` name, with the credentials in there. Before, it read `.npmrc` files only and looked up the names of those private packages on registry.npmjs.org. The files count for the package manager they belong to, in its order, together with your own ones and variables such as `YARN_NPM_REGISTRY_SERVER` and `BUN_CONFIG_REGISTRY`. An `.npmrc` that your package manager ignores still counts where nothing else names a registry: any with Yarn 2 and newer, and with Bun the global one.
- inup also asks the registries in pnpm's own global files (`config.yaml` and `auth.ini` with pnpm 11 and newer, `rc` with pnpm 10 and older) and in the `pnpm_config_registry` and `pnpm_config__auth` variables, with the tokens in there, and reads the file that pnpm uses in place of your `.npmrc`. Before, it looked those packages up on registry.npmjs.org. It reads what your version of pnpm reads. Without `packageManager`, a registry that only these places name, such as a mirror, is used.
- A login in the address of a registry (`https://user:password@…`) is sent to that registry, as the package managers do. Before, inup left it out.
- A broken `pnpm-workspace.yaml` is no longer quoted in the `--debug` log, because the line may hold a token. The log names the line instead.
- With the native core, a registry's token no longer reaches another host. When a redirect led to another host and that one redirected again, the second request carried the token, over plain http too.
- A registry that redirects is handled like in npm, pnpm, Yarn and Bun: the request follows, with the package names in it. Package lookups do that now without the native core, too; before, they failed. A token goes along only to the same scheme, host and port, or from http to https on the same host. The native core no longer sends the next host the address it came from, which may hold a token, and no longer writes that address into the `--debug` log.
- An audit that the registry redirects with 301, 302 or 303 is reported as not checked. Such a redirect leaves out the list of packages, and an empty answer read as no known vulnerabilities.
- A failed download of the native core no longer writes the whole address of the file into the `--debug` log, only its scheme, host and port.
- A registry token with a line break or another character that can't be sent, as a badly pasted secret may have, was printed in full in the warning about the failed audit and in the `--debug` log. The warning now says what is wrong with the token without repeating it.
- Where a variable gives a registry's host or port (`registry=https://${REGISTRY_HOST}/`), warnings, reports and the `--debug` log name the setting and its file instead of the address. They never fill a variable of a config file into an address or a path, so a project's `.npmrc` can't make inup print what is in your environment.

[The guide](docs/guide/faq.md#do-private-registries-work) says which files count, when a private name can still reach the public registry, and what to do about it.

### Added

- inup uses the release-age cooldown your package manager is already configured with: `minimumReleaseAge` in `pnpm-workspace.yaml`, `npmMinimalAgeGate` in `.yarnrc.yml`, `min-release-age` in `.npmrc` and `minimumReleaseAge` in `bunfig.toml`, together with their exclusion lists, durations such as `"7d"` in Bun and variables such as `"${AGE:-1d}"` in Yarn. Before, inup could write a version that was too new and the install then refused it. `--minimum-release-age` and `minimumReleaseAge` in the inup config still take precedence, and `0` turns the cooldown off. ([#214](https://github.com/donfear/inup/issues/214))
- `minimumReleaseAgeExclude` accepts versions (`"webpack@4.47.0 || 5.102.1"`), to take one vetted release early, and exceptions (`"!@myco/legacy"`).
- The `--json` report has the held-back version that fixes a known vulnerability in `vulnerability.heldFix`, with how many advisories it fixes, how many it has itself and what to change to get it now, and counts them in `summary.heldFixes`. One that `ignoreMajor` rules out as well is in `vulnerability.ignoredFix`. The entries of `heldByCooldown` have `current`, `vulnerability` and `auditFailed` too.
- Scripted runs print the cooldown in effect and where it was set, and the `--json` report has it in `cooldown.source`.
- `--apply --json` says what it wrote: each upgraded entry has the new specifier in `applied`, and `summary.applied` counts them. Before, only a second run could tell.
- The `--json` report lists every `package.json` it couldn't read, with the reason, in `unreadable`.
- `inup --agent` prints a report made for AI agents: one entry per package however many files declare it, vulnerable ones first, with the commands to run next. In a monorepo with 3,000 outdated entries it is 32 KB, where `--json` is 1.2 MB. With `--apply` it says what was written and what is left. What could not be checked is counted in the same sentence as the updates, and when the config keeps inup from asking a registry, the reason is in the report. Text written by packages is quoted, so it can't pass for the report's own, and the suggested commands leave out names that a shell could run.
- Vulnerable packages in the `--json` report have the installed version in `installed`, from `node_modules` or, with Yarn Plug'n'Play, from `yarn.lock`, and in `advisoriesByVersion` what npm knows about it and about each version on offer. A vulnerable range often has a safe version installed, and `--agent` says so.
- A known vulnerability is reported when there is nothing to upgrade to as well. `--json` lists these packages in `vulnerableWithoutUpdate`, with the reason: no version on offer or held back fixes it, `ignoreMajor`, the cooldown or both hold the fix back, inup doesn't offer the version with the fix, or nobody could be asked. The text report, `--agent` and the GitHub Action's pull request name them too, and so does the picker when it has no updates to show and used to say "up to date". For a vulnerable version that itself came out within the release-age cooldown, `--json` has its age in `installedInCooldown`.
- The reports name the packages that weren't checked because the config ignores them. In `--json` they are in `ignored`, and `unaudited` has each registry that didn't answer about vulnerabilities, with the reason and its packages.
- A skill that teaches coding agents to update dependencies with inup: `npx skills add donfear/inup`, or `/plugin install inup --marketplace donfear/inup` in Claude Code. ([guide](docs/guide/agents.md))
- `inup vite react --agent --changelog` (or `--json`) adds the release notes of every version between the one you declare and the latest, breaking releases first.
- `report-schema.json`, a JSON Schema of the `--json` report, ships with the package.

### Changed

- If your package manager has a release-age cooldown, inup now offers fewer updates than before: the versions it holds back are counted and listed, and `--apply` leaves them. A cooldown in your home folder (`~/.npmrc`, `~/.yarnrc.yml`, `~/.bunfig.toml`) counts too, in every project that sets none itself. Such a run reads more data from the registry.
- With a release-age cooldown, `--check` now exits 1 for a known vulnerability whose fix the cooldown holds back, and for one in a version you declare that came out within the cooldown. It used to exit 0 when there was nothing to update. Any other vulnerability that no upgrade on offer fixes still doesn't make it exit 1.
- `--check` exits 2 when a `package.json` could not be read, as it does for a package that could not be looked up. It used to exit 0 and say that everything was up to date. A file that is broken on purpose, such as a test fixture, now fails the check too: add its folder to `exclude` in the config file.
- `summary.vulnerable` in the `--json` report, and the GitHub Action's `vulnerable` output, count every dependency with a known vulnerability. Before, only outdated ones counted. `[.outdated[] | select(.vulnerability)] | length` still gives the old number.
- The `.npmrc` of a workspace member no longer counts when inup is started there, because npm, Bun and pnpm 11 and newer ignore it as well. A warning says so when it names a registry or a token: move those lines to the `.npmrc` in the workspace root. With pnpm 10 and older and with Yarn 1, which do read it, it still counts.
- `npm_config_registry` no longer beats an `.npmrc` with pnpm 11 and newer, which ignore that variable. Where no file names a registry, it still counts.
- When versions of your package manager would ask different registries for a package, and inup can't tell which version you use, it doesn't look that package up. That can happen with pnpm, Yarn and Bun, when several files or variables name different registries, or when only some versions read the one that does. A warning names the files: write `"packageManager": "pnpm@12.21.0"`, or whichever you use, into package.json.
- inup offers nothing above the version the registry's `latest` tag is on, unless yours is above it already. That tag is what `npm install <name>` gives you. Before, inup took the highest version number: react-native went to 1000.0.0, which was published by accident, and expo to a version of the next line.
- A deprecated version is no longer offered while one that isn't deprecated fits.
- The text, `--json` and `--agent` reports, the picker and the GitHub Action's pull request say which newer versions inup leaves out and why: above the `latest` tag, deprecated, a prerelease or one of another channel. They are in `notOffered` in the `--json` report and in the picker's details (`i`). When nothing on offer fixes a known vulnerability, inup looks at every other newer stable version and names the lowest one that does, with the reason why it isn't on offer, in `vulnerability.notOfferedFix`. A deprecated version in the declared range that has the fix is named next to a major update that has it too, and the text report no longer says "fixed by latest only". A package that has only prereleases is listed with these newer versions and no longer counts as up to date. ([guide](docs/guide/ci.md#which-versions-are-offered))
- `m` and `l` pressed while packages are still loading also select the ones that come in later, until you press `u`. The line that counts the packages says so. With only vulnerable packages shown (`v`), that goes on after loading, for as long as the security audit runs, and the line stays. Each press keeps the filter you had then, also for the packages that come in later, and a row you change yourself stays as you left it. Before, they selected only what was on the list at that moment, and the rest was left out without a word.
- An exact version below 1.0.0 no longer jumps to a breaking version by default. `"0.2.3"` now goes to the newest `0.2.x` instead of to `0.9.0`, and `"0.0.3"` stays, as with `^`; the same holds for `=0.2.3` and `>=0.2.3`. The newer version is still listed as the latest, in the picker's last column and in every report, and `--target latest` takes it. So `--save-exact` run twice changes nothing the second time.
- A project that lies in the folder of a workspace without being listed as a member, such as `examples/demo`, is installed in its own folder, with `--apply` and in the picker. Before, inup changed its `package.json` but installed only the workspace, so its lockfile stayed out of date. One that was never installed, such as the templates of a `create-*` package, stays that way: if it has neither a lockfile nor a `node_modules` folder, and the lockfile of the workspace doesn't name it, inup writes the new versions but runs no install, and one line names those projects. A `yarn.lock` of Yarn 1 and a `bun.lockb` name no projects, so there the line says that the workspace doesn't seem to list them, and what to do if it does. The same goes for the packages of a nested workspace that has no lockfile. Start inup in such a folder to have it installed. `--agent` names all projects that get no install, and the `--json` report has them in `notInstalled`.

### Fixed

- A prerelease is offered only the later ones of its own channel. Builds with a commit hash in the version (`0.0.0-canary-1620f7b9-20261111`) were ordered by the hash, so a plain `--apply` could replace a build with one from years before. They are left alone now until there is a newer stable version, or the `latest` tag is on a prerelease of a later version.
- `--target latest` takes a prerelease to the newest stable version, when that is newer. Before, a beta of 2.0.0 went to the release candidate of 3.0.0, past the stable 2.1.0. Without a newer stable version it goes to the prerelease the `latest` tag is on, if there is one, and otherwise stays within its channel.
- An unchanged project gives the same report in every run: `--json`, `--agent`, the text report, `--check`, `--apply` and the warnings used to come in another order nearly every time in a monorepo, so a saved report always looked changed. The entries of one package now stand in order of the declared version, lowest first, in the picker too.
- Package names are sorted the same way on every machine. The language of the terminal used to decide, so `zod` came before `typescript` with an Estonian one, and `chalk` after `husky` with a Czech one.
- An upgrade is called a fix only when the new version has no known vulnerability itself. inup used to compare the new version with the advisories of the old one, so it offered swiper 6.8.4 as the fix for 6.5.0 although 6.8.4 has a critical one of its own. Now it asks npm about the versions it offers, for `--json`, the text report and the GitHub Action. If npm doesn't answer, they say that it wasn't checked.
- A known vulnerability no longer goes unmentioned when the version that fixes it is still held back by the release-age cooldown. inup used to call such a project up to date: `--check` exited 0 and `--json` counted no vulnerabilities. Now the report, `--apply`, the picker and the GitHub Action's pull request say which version fixes it, what holds it back and how to take it early. inup still doesn't install it by itself. If your package manager has a cooldown of its own that would refuse that version too, inup names both lists to add it to.
- With a release-age cooldown, a known vulnerability in a version you declare that came out within the cooldown is reported even when no newer version fixes it. That may be a bad release, and an older version may be safe. Before, inup said everything was up to date.
- With a release-age cooldown, the reports and the picker show the Node.js version and the deprecation message of the version that is offered. When the cooldown held the newest version back, they showed neither.
- A held-back version within the declared range is reported when a newer major is on offer too, or when `ignoreMajor` rules that major out. Before, it was reported only when it was newer than everything on offer.
- A version at or below the installed one no longer counts as the fix for a vulnerability. `fixedByLatest` in the `--json` report could be `true` for an older version when the installed one was inside the cooldown. Without a cooldown, too, `fixedByRange` could be `true` for a prerelease with nothing newer in its range: for `^1.0.0-beta.2` inup looked at 1.0.0 instead. It is `false` now.
- `ignoreMajor` holds back a new `0.y` (or `0.0.z`) for exact versions, `>=` and `~0.0.z` too, not only for `^`.
- The text report and the summary after an upgrade call an update major only when it is one by its version number. `~1.2.3` to 1.9.0, which `~` leaves out but which breaks nothing, is now "outside its range".
- With `--verify`, an upgrade that can't be installed is reported as that, with `installFailed: true` in the `--json` report and a list of its own in the GitHub Action's pull request. It used to be blamed on the verify command, which never ran with it.
- A package that asks for a Node.js version in words, not as a version range, no longer has those words shown as a requirement.
- Release notes are found when a changelog heads 9.0.0 with `## 9.0`, as lru-cache does.
- The picker opens the right page for packages whose repository is an SSH or `git://` address. It used to open `https://github.com/ssh://git@github.com/…`.
- Release notes of a package in a monorepo come from its own releases and its own changelog. The picker could show the notes another package in the repo published under the same version number.
- An upgrade whose `package.json` or `pnpm-workspace.yaml` disappeared while inup ran is no longer counted in "Successfully upgraded".
- A `package.json` that can't be read (a stray comma, a merge conflict marker) is named in a warning, with the reason. inup used to skip it without a word, so its dependencies looked up to date. Of many such files, the warning names five and counts the rest. The picker no longer ends with "Everything is up to date" when there is such a file.
- A `package.json` holding `null` or a list no longer stops the whole run.
- `exclude` patterns in the config file are matched from the config file's directory. When inup ran in a subdirectory of the repo, a pattern such as `^packages/legacy` matched nothing and the excluded packages were reported and upgraded. A directory you run inup in is still scanned, even if a pattern excludes it or everything in it (`^packages/legacy/.+`).
- One registry that can't answer the security-advisory request no longer wipes out the audit for every package. Before, a scoped registry that was down or had no advisory endpoint (common for private registries) made inup report no vulnerabilities at all, even for public packages. Now only that registry's packages go unchecked: one warning names the registry and its packages, and `--json` flags each one with `auditFailed: true` and counts them in `summary.auditFailed`. The picker keeps the badges it has, says "Audit failed for 2 of 40", and asks the failed registry again when you press `s`.
- `--json` reports `summary.vulnerable` as `null`, not `0`, when no package could be audited, so a failed audit no longer reads as a clean one. The GitHub Action leaves its `vulnerable` output empty then, and the pull request names the packages that were not checked.
- The picker no longer crashes, losing your selection, when the details, help, theme or timings box is open in a terminal narrower than about 60 columns, or gets resized to that.
- Boxes in the picker fit small windows: long lines wrap or are cut inside the border, and a box that is too tall scrolls. Before, the right border broke, the top of the screen scrolled away, and the end of the theme list couldn't be reached.
- The picker draws each update at once. Closing the timings box (`!`) could leave a garbled header, boxes had patches in the wrong background color, and the last column of the list could go missing in xterm and Terminal.app.
- Emoji in descriptions and release notes no longer push the border out or scroll the screen in terminals that show them wider, such as the one in VS Code.
- In a narrow terminal the picker's status line gives up its key hint before the number of selected packages, failed lookups or the audit result.
- The GitHub Action's pull request names the versions it writes. With `target: latest` it named the newest version in the declared range and listed the major as "not applied", while the diff had the major. With `target: patch` it could name the wrong version too. Every upgrade in the pull request that is major by its number is now marked.
- When several `package.json` files declare a package, the GitHub Action's pull request shows it once with all their ranges, and with the worst of what is known about them. It used to show the first one only, so a vulnerable range went unmentioned when another file declared a safe one. The numbers in its first line are those of `summary` in the `--json` report.
- The GitHub Action's pull request calls a vulnerability fixed only when the version that is installed afterwards is without it. When `overrides`, `resolutions` or the lockfile kept the vulnerable version, it still said "fixed", because `package.json` asked for a newer one. If inup can't tell which version is installed, the pull request says so.
- The GitHub Action's pull request names the packages that couldn't be looked up, for example because a registry token has expired, and the `package.json` files that couldn't be read. They were missing without a word, just like packages that are up to date.
- The text of a GitHub Action pull request with hundreds of upgrades is no longer cut off somewhere in the middle. GitHub takes 65,536 characters, so each list now stops in time, with the vulnerable packages first, and says how many more there are.
- Text from packages and security advisories can't add links, mentions or formatting to the GitHub Action's pull request. It is shown as code.
- Text from security advisories can't send escape codes to your terminal or hide a comment from you, and package text can't switch the direction in which a line is shown.
- Upgrading a dependency changes only its version in `package.json`. inup used to write the whole file out again, which put `"workspaces": ["packages/*"]` on three lines, moved keys that look like numbers to the front, and turned `1.0` into `1`.
- A dependency removed from `package.json` while inup runs is reported as skipped. inup used to add it back.
- Upgrading a pnpm catalog entry changes only that version in `pnpm-workspace.yaml`. inup used to write the whole file out again, so one upgrade could re-indent every line, re-wrap long lists and turn CRLF line endings into LF.
- Catalogs whose name YAML reads as a number (`catalogs: { 18: … }`, used as `catalog:18`) are upgraded. inup reported success for them but left the file unchanged.
- A catalog entry removed from `pnpm-workspace.yaml` while inup runs is reported as skipped and no longer counted as upgraded.
- When the `package.json` of the directory inup runs in can't be read, one line names the file and the reason. It used to be a stack trace.
- `--apply` always says what it did. When it had nothing to write, it printed nothing at all. Now it lists what is outdated and what keeps each package as it is: the `--target`, a peer range or a pnpm patch.
- A value of the wrong type in the config file is reported, such as `"ignore": "react"` instead of a list, a list inside a list, or `"native": "false"`. It was dropped without a word, so `--apply` upgraded the packages it should have left alone. inup still goes on without it.
- `--apply` upgrades a pnpm catalog entry that one package uses as a peer dependency and another as a regular one, and a warning names the packages whose peer range moved with it. Whether it did depended on which package it read first. An entry that is only a peer dependency is still never written.
- The confirmation in the picker lists everything it will write. A package whose rows go to different versions was one line with the first of them, so a major upgrade could go unseen: `react → ^17.0.9 (range) (2 instances)` when one of the two went to 19. Now each has a line, with the declared version and where it is declared, major upgrades are marked `major`, and when the list does not fit the window, the number of packages and majors stands next to the question.
- Pressing `Enter` in the picker before everything has loaded says how many packages are not included. `N` goes back to the list, which has gone on loading.
- The summary before an upgrade counts `pnpm-workspace.yaml` as itself and not as a `package.json`, and with `-g` it shows the exact versions that are installed and no longer speaks of a `package.json`.
- A registry that stops in the middle of an answer no longer leaves inup loading forever. After 30 seconds without a byte the package is asked for again, and the security audit gives up after 10 seconds without an answer, or 30 when an answer has begun.
- A registry that asks to be left alone for an hour no longer keeps inup waiting that long. It waits for up to two minutes; when the registry asks for more, the package is reported as failed at once.
- Each project is installed with its own package manager: the one that `packageManager` in its package.json names, else the one its lockfile belongs to. Before, `npm install` ran in a Yarn, pnpm or Bun project below an npm one, left its lockfile out of date and added a `package-lock.json`. `--package-manager` still decides for all.
- A package that is in several lockfiles has all of them brought up to date: one that two workspaces list, one that is linked into several, and one that Yarn 1 has in its workspace although `!` excludes it. Before, inup installed in one place only.
- With pnpm 9 and 10, a project that the workspace around it doesn't list is installed, with `--ignore-workspace`. These versions take `pnpm install` there for an install of the workspace. The patches of the workspace no longer hold a package back in such a project either.
- Yarn 2 and newer refuse to install a project inside another one unless it is a member of its workspace or has a `yarn.lock` (an empty one will do). inup says so and what to do, and installs the rest.
- inup no longer follows links out of the folder it scans. Before, `--apply` upgraded and installed the linked project, such as a checkout next to yours. A line on stderr names those links. Links that stay inside still work, and a linked `package.json` counts once.
- When `--verify` puts an upgrade back, it puts back the lockfile of every project, whichever package manager it belongs to. A `bun.lockb` came back damaged before, and a lockfile that the upgrade had created stayed.
- A repository with a `pnpm-workspace.yaml` and no lockfile is installed with pnpm, not npm. `npm-shrinkwrap.json` counts as a lockfile of npm.
- Started in a workspace member with a lockfile left in it, inup uses the package manager of the workspace and installs at its root.

## [1.9.1] - 2026-11-14

### Added

- Editor autocomplete for the config file. inup now ships a JSON schema, and `inup --init` writes `inup.config.jsonc` with a `"$schema"` line pointing at it, so editors such as VS Code complete field names, show what each field does, and flag typos and out-of-range values. VS Code asks once before it trusts the schema's address; if inup is in your `devDependencies`, `"$schema": "./node_modules/inup/config-schema.json"` works offline without asking. inup ignores `"$schema"` instead of warning about an unknown key. Older inup versions don't read `inup.config.jsonc`.

### Changed

- `inup --init` replaces an existing config instead of writing a second file next to it. It asks first, naming every file it will delete, and leaves `inup.config.jsonc` as the only config in the directory. `.inuprc` and `.inuprc.json` still work, but the docs now show `inup.config.jsonc` and `inup.config.json`.
- A directory with more than one config file gets a warning naming the one inup reads and the ones to delete, since edits to the others do nothing. Projects where an older `inup --init` wrote `.inuprc` next to `inup.config.json` will see it once they upgrade; delete the file it names.
- The picker fills in from the top while packages load, instead of rows appearing mid-list and pushing the ones below them down. inup now asks the registry about packages in the order the list shows them, and a package that loads early waits up to 0.3 s for the ones listed above it. The list is still complete the moment the last package loads.

### Fixed

- A config file saved with a byte order mark, as Windows Notepad does, is read instead of failing with `Unexpected token`.
- An empty config file, or one with every line commented out, means the defaults, with a warning, instead of failing with `Unexpected end of JSON input`.
- A config file that is a broken symlink fails with an error naming it, instead of inup quietly reading the next config file in its place.

## [1.9.0] - 2026-10-24

### Added

- Name the packages to check: `npx inup react "eslint-*"` looks up only those, in the picker and with `--json`, `--check` and `--apply`. Names and glob patterns work as they do in `--ignore`, and a name that matches no dependency gets a warning instead of looking up to date. Set `"only"` in `.inuprc` to limit every run; names on the command line replace it, and `inup "*"` checks everything. The picker's header and the start of a headless run name the packages a run is limited to, so a missing comma in `inup -i react react-dom` shows.
- `--verify "npm test"` keeps only the upgrades your tests pass with, in the picker and with `--apply`. inup runs the command after upgrading, and if it fails, puts everything back and tries one package at a time, reverting each one that breaks it. It won't start if the command already fails. Set it for a project with `"verify"` in `.inuprc`, and skip it for one run with `--no-verify`. In the `--json` report a reverted upgrade carries `revertedByVerify`, and the GitHub Action lists it in the PR instead of marking it applied.
- `npx inup -g` upgrades your globally installed packages, with changelogs and the audit like any project. It uses npm unless you pass `--package-manager pnpm` or `--package-manager bun`, and also works with `--json`, `--check` and `--apply`.
- `--no-audit` skips the vulnerability check, for runs where you only want to know what is outdated. The `--json` report then gives `summary.vulnerable` as `null` instead of a count, so a skipped check is never read as a clean one. The picker says "Audit off" and still runs the check when you press `s`.

## [1.8.8] - 2026-10-22

### Changed

- Faster first runs in big projects on a fast connection. inup now unpacks the largest registry responses on your other CPU cores, so it no longer waits for one core to work through them after the downloads have finished.
- Faster first runs in big projects. inup now reads each version number once when it sorts a package's versions, instead of on every comparison, which took about a third of its work when nothing was cached yet.

### Fixed

- When the registry's vulnerability check does not answer, inup gives up after 10 seconds instead of a minute. Scripted runs (`--json`, `--check`, `--apply`) used to wait out the full minute before reporting, and then listed no vulnerabilities without saying why. They now warn on stderr that vulnerabilities could not be checked.

## [1.8.7] - 2026-10-21

### Changed

- Faster startup: the `inup` command now ships as one bundled file instead of a few hundred small ones that Node had to find and read one by one, so every run starts sooner, `inup --version` and `--json` included. Using inup as a library is unchanged.

## [1.8.6] - 2026-10-21

### Changed

- The picker's security audit finishes sooner. It checks every dependency in one request, sent while versions are still loading, instead of one request for every 20 packages after they appear.
- Faster startup for `--version` and scripted runs (`--json`, `--check`, `--apply`). They no longer load the libraries that measure text width for the picker, and a project without a `pnpm-workspace.yaml` no longer loads the YAML parser.
- Upgrading starts the install straight away. inup no longer runs `pnpm --version` (or the npm, Yarn or Bun equivalent) before each install, which cost about 0.1 s per project. A missing package manager is still reported by name, along with the folders that need an install.
- The picker loads sooner. inup starts finding and checking your packages while it looks at your git working tree, and keeps going while the dirty working tree warning waits for your answer, so the list is usually complete by the time you press `y`. Answering no still exits right away.
- inup starts checking the registry while it is still looking for `package.json` files, instead of waiting for the whole repository to be scanned, so results arrive sooner in monorepos.

## [1.8.5] - 2026-10-10

### Added

- The picker marks a package with `[PATCH]` when upgrading it would leave a pinned pnpm patch unused, and `i` shows which patch. `m` and `l` skip these packages; you can still select one by hand.

### Fixed

- `--apply` and the GitHub Action no longer fail with `ERR_PNPM_UNUSED_PATCH` when a package has a pnpm patch pinned to its installed version (`patchedDependencies: { next@16.3.5: … }`). Such a package is now left alone and the rest of the upgrades go through. It is named in a warning, gets `heldByPatch` in the `--json` report and its own table in the Action's PR body, so you know to upgrade it by hand and re-create the patch.

## [1.8.4] - 2026-09-23

### Added

- The status line counts the packages you have selected, and says how many of them the current filter hides, since `Enter` upgrades those too.

### Changed

- The native core is on by default. The first interactive run downloads it for your platform and later runs use it; scripted runs (`--json`, `--check`, `--apply`, CI) use it once cached but never download it themselves. Turn it off with `--no-native` for one run or `"native": false` in `.inuprc`.
- `Space` selects the in-range update instead of the latest one, so it no longer picks a breaking major version by default. `→` still takes you to latest, and a package whose only update is a major one still gets latest.
- In the picker, `m` and `l` no longer select `peerDependencies` rows. You can still pick a peer range by hand.
- `ignoreMajor` in `.inuprc` also holds back a new `0.y` minor (or `0.0.z` patch) of a package below `1.0.0`, which npm's `^` treats as breaking.
- In `--json`, `hasMajorUpdate` and `summary.major` now cover any `latest` beyond the in-range target, including a new `0.y` under `^0.y.z` and a new minor under `~x.y.z`.

### Fixed

- `u` unselects every package, not only the ones the current filter shows. Selections hidden by a filter used to survive it and get upgraded on `Enter`.
- The help for `←` lists the order it actually moves in (latest → range → none).
- Pressing Esc or an arrow key at a `[y/N]` prompt (the dirty working tree warning, or `--init` asking to overwrite a config) no longer crashes inup. Esc answers no, and arrow keys are ignored.
- Running inup inside one package of a pnpm, Yarn or Bun monorepo now uses the monorepo's package manager. Before, it fell back to npm with a warning and ran `npm install` in that package, which failed on `workspace:` versions or left a stray `package-lock.json`. inup looks in parent folders up to the repository root for the lockfile or `packageManager` field, and never uses a lockfile left in your home folder.
- The vulnerability audit now finds advisories for dependencies declared with a combined range such as `^1.2.0 || ^2.0.0` or `>=1.2.0 <2`. It checks the lowest version the range allows; before, the range was sent as it was and matched nothing, so known vulnerabilities went unreported.
- Uncommenting a field in the `.inuprc` that `inup --init` writes no longer breaks the file. Config files now accept trailing commas, so you can switch on any commented-out field, or several, by deleting the `//`.
- A config file inup can't parse now stops the run with an error naming the file and where parsing failed (exit code 2). Before, inup printed a warning and carried on with a config from a parent directory, or with none, so a setting such as `minimumReleaseAge` could be off without you noticing.
- An unknown field in the config file, such as a misspelled `minimumReleaseAge`, now prints a warning naming the field and the file, with a suggestion when it looks like a typo. It used to be ignored silently.
- Upgrades no longer damage specifiers that aren't a single version. `^17.0.0 || ^18.0.0` lost its second range, `>=1.2.0 <2.0.0` lost its upper bound, `1.x` became an exact version, and `patch:`, `jsr:`, `user/repo#v1.2.3` and git URL specs got a new version spliced into the middle. inup now only upgrades a plain version (`1.2.3`, `^1.2.3`, `~1.2.3`, `>=1.2.3`, `=1.2.3`), in `package.json` and in pnpm catalogs. Anything else is left exactly as written and not listed, the way `workspace:` and `npm:` specs already were.
- Errors exit with code 2, as documented, instead of 1: an unknown flag, an invalid flag value, or a run that fails. Under `--check`, exit code 1 now only ever means updates exist, so a typo in a CI command no longer looks like outdated dependencies.
- Cancelling with Ctrl+C exits with code 130 (143 when stopped with `SIGTERM`) instead of 0, so `inup && git commit …` no longer carries on after a cancelled run. Quitting the picker with `q` still exits 0, and the "Operation cancelled" notice goes to stderr so it never lands in `--json` output.
- The package list no longer breaks on terminals narrower than 84 columns, including the standard 80. Rows wrapped there and scrambled the screen as the list updated; they now tighten their spacing to fit down to 60 columns, and anything still too wide is cut off at the edge instead of wrapping.
- The info modal (`i`) no longer shows the wrong release notes when they come from a package's `CHANGELOG.md`. Looking up 1.2.3 could land on the 1.2.30 or 1.2.3-beta.1 section, and a patch release could run on into the notes of the release below it.
- Release notes are found in changelogs that put versions under `#` or `###` headings, as conventional-changelog and standard-version write them, not only `##`.
- When a run finds nothing to upgrade, the picker closes by itself once the scan finishes and prints the summary, instead of waiting on an empty list for you to press `q`. A panel or search you have open is left for you to close first, and the picker stays open while `c` is showing packages held by the cooldown.
- `--help` now gives the real location of the `--debug` log, an `inup` folder in your system temp directory, instead of `/tmp`.
- `CI=false` and `CI=0`, which Create React App setups and some shells export, no longer switch inup to the headless report; any other non-empty `CI` value still does.
- inup opens the interactive picker only when both stdin and stdout are terminals. With stdin redirected (`inup < /dev/null`) it prints the report instead of opening a picker that could never receive a key and then exiting 0 as if nothing needed doing. `inup --init` likewise refuses to overwrite an existing config instead of asking a question nobody can answer.
- When the terminal can't provide keyboard input, inup fails with an error saying the picker needs an interactive terminal and pointing to `--json` and `--check`, instead of promising a "fallback interface" that didn't exist and exiting as if nothing was selected.
- You can type `/` in the search, so scoped names like `@types/node` can be found. `/` used to end the search, and the letters after it were taken as shortcuts, so typing `types/node` could switch off devDependencies (`d`) and optionalDependencies (`o`) and keep them off on the next run. Press `Enter` to apply a search and `Esc` to clear it.
- Pressing `i` when the list is empty no longer opens an invisible info panel that ate the next key, so `q` quits on the first press.
- `--apply` and the GitHub Action no longer rewrite `peerDependencies`. A peer range says which versions of the host your package supports, so bumping it (for example `^4.0.0` to `^4.18.1`) quietly dropped support for every older version. Outdated peer ranges still show up in `--json` and the plain report, and the Action's PR body no longer lists them as applied.
- `--dir` reads registries and credentials from that project's `.npmrc`. It used the `.npmrc` of the directory you ran inup from, so private packages could be looked up and audited on the wrong registry, or with the wrong token.
- A private registry that refuses access (401 or 403) no longer looks like a package that doesn't exist. inup prints one warning per registry, naming it and how many packages it refused, so you know to check the token in your `.npmrc`. The warning goes to stderr, so `--json` output stays clean, and the token is never printed.
- The in-range update (the range column, `--apply` with the default `--target minor`, and the GitHub Action's default) follows each range's operator instead of taking the newest version of the same major. `^0.2.3` stays on `0.2.x`, because a new `0.y` is breaking; `^0.0.3` gets no in-range update; `~1.2.3` stays on `1.2.x`. Exact pins and `>=` still move to the newest version of their major. Newer versions outside the range still show as the latest update, and `--target latest` still applies them.
- `--target patch` no longer bumps a `^0.0.z` range, which allows no newer version.
- A full disk, a crash or a kill while inup saves your upgrades can no longer leave a cut-off `package.json` or `pnpm-workspace.yaml`. The file keeps its old contents until the new version is completely written.
- After writing upgrades, inup runs the install in every project it changed — each workspace root and each standalone project with its own lockfile — instead of only the first one, which left the other lockfiles out of date.
- inup no longer says an upgrade succeeded before the install has run. If the install fails, or the package manager isn't installed, it exits with an error naming each directory that still needs an install and the command to run there. A missing package manager used to print a warning and exit 0, so `--apply` in CI passed with an out-of-date lockfile.
- A dependency whose value isn't a version string, such as `"foo": null`, no longer stops the whole run with "Cannot read properties of null". inup skips that entry and checks the rest.
- A package.json saved with a UTF-8 byte order mark (some Windows editors add one) is read like any other. Before, a nested one was quietly left out of the scan and one at the root stopped the run with "Unexpected token". Upgrading such a file keeps the mark.
- A package inup could not look up on the registry (outage, expired token, not published) no longer counts as up to date. `--check` exits 2 instead of passing, headless runs print a warning naming the packages, `--json` lists them in a new `failed` array with a `summary.failed` count, and the interactive picker keeps the "unavailable" count on screen and no longer ends with "Everything is up to date". Your own workspace packages that were never published don't count as failed.
- In a monorepo that declares one package at different versions, for example `lodash@^3` in one workspace and `lodash@^4` in another, the vulnerability audit now checks each version. Before, it checked only one of them and showed those advisories on every entry for that package, in the list and in `--json`. A vulnerable version could look clean, and a safe one could look vulnerable.
- When the vulnerability audit gets no answer, because the network failed or a registry does not support advisory checks, the status line now says `Audit failed` instead of showing the audit as complete with nothing found. If nothing could be checked, press `s` to try again.

### Security

- The vulnerability audit now asks the registry your `.npmrc` sets for each package, with the same credentials. Before, every dependency name, private ones included, was sent to the public npm registry.
- Text that comes from the npm registry or GitHub (package descriptions, deprecation messages, release notes) is shown with terminal control codes removed. A package could otherwise use them to change your terminal title, write to your clipboard, or redraw what is on screen.
- The native core download trusted whichever registry served it. A project's `.npmrc` could point inup at another registry, and inup would cache the native code that registry sent and load it on every later run, in every project. inup now downloads and loads only the native core released with it, and checks the cached copy again on every run.

## [1.8.2] - 2026-09-22

### Changed

- An unknown `--target` or `--package-manager` value is rejected with the list of allowed choices, and an empty value is rejected too instead of silently meaning the default.

### Fixed

- Ctrl+C exits straight away and no longer tells you to press it again for a second press it never waits for.
- inup no longer loads a `.env.local` file from the project it is installed in. Values from that file could change how inup ran.
- The performance panel (`!`) names the key that closes it, instead of `I`.

## [1.8.1] - 2026-09-18

### Added

- Release-age cooldown: `--minimum-release-age <minutes>`, or `minimumReleaseAge` in `.inuprc` (minutes, the same name and unit pnpm uses), never offers a version published more recently than the window — not in the picker, not in reports, and not under `--apply`. Freshly published versions are the ones most likely to be a compromised release nobody has caught yet. `minimumReleaseAgeExclude` exempts packages you publish yourself, and the GitHub Action takes the same window as a `minimum-release-age` input.
- The cooldown says what it withheld instead of quietly showing you fewer updates: a `[HELD]` badge on the row, the withheld version and its age in the info modal (`i`), a `heldByCooldown` array in `--json`, a recap in the plain report, and a table in the Action's PR body. A package waiting out its cooldown never looks the same as a package that is up to date.
- Packages whose every newer version is inside the cooldown window are not outdated, so they have no row in the picker. The header counts those separately as "fully held" and `c` brings them into the list. They can't be selected — there is nothing to upgrade to yet. A `[HELD]` badge on a normal row means something different: that package has an upgrade you can take, and something newer than it was withheld. Either way, `i` names the withheld version, how old it is, and how long is left before inup will offer it.
- `--json` reports whether the cooldown could act at all. Registries that don't publish release times leave it inert, and `cooldown.publishTimesAvailable` says so, so CI can gate on the control working rather than on it finding nothing.

### Changed

- The `--json` report is now `schemaVersion` 2. Only additions; nothing was removed or renamed.
- Faster project scan on large repositories.
- Directories whose name starts with `__` (`__fixtures__`, `__mocks__`, `__tests__`, …) are no longer scanned, so test fixture manifests no longer show up as unavailable packages. `scanDirs` in `.inuprc` scans them again, and now also works for directories starting with `.`.

## [1.8.0] - 2026-09-17

### Added

- Experimental native core, written in Rust, for fetching and parsing registry data: about half the CPU and a quarter less memory on large projects, with the list staying responsive while packages load. Turn it on with `--native` or `"native": true` in `.inuprc`; `--no-native` turns it off for one run. inup downloads the core for your platform once, verifies it against the registry checksum, and falls back to the standard core wherever it can't be used.

## [1.7.3] - 2026-09-17

### Changed

- Smaller install: inup no longer depends on `undici`, which was about 40% of its installed size. Registry requests now use Node's built-in HTTP client, with the same connection limits and timeouts.

## [1.7.2] - 2026-09-13

### Changed

- The interactive picker opens before repository scanning, keeping discovery and loading on one branded screen. Quitting cancels pending registry requests, and scan failures restore the terminal before printing the error.
- The interactive picker now supports `q` to quit, Home/End and PgUp/PgDn navigation, and keeps its shortcut footer within narrow terminals.
- `--json` and `--check` start the vulnerability audit as soon as the dependency list is known, overlapping it with the registry fetch instead of adding its round-trip (~300 ms) after the last package resolves. The audit now covers every declared dependency's current version; the report still lists advisories for outdated packages only.
- Faster startup: the CLI loads only the code path it runs (headless runs no longer load the interactive UI) and enables Node's compile cache, taking about 60 ms off every invocation.

### Fixed

- Page navigation stops at the first and last package instead of wrapping around the list.
- Cold runs (empty ETag cache) no longer take 2–5× longer than they should. The adaptive controller judged goodput by completions per second, and since full packuments range from a few KB to several MB, a window that happened to contain big packages looked like a stalled link: parallelism collapsed to 3 and stayed there. Download-heavy windows are now measured in streamed bytes per second, and a link that proves wide is held at the full pool for the run. On a 190-package project a cold run went from 5–24 s to a steady ~5 s, matching a pinned `--concurrency 24`; warm runs are unchanged.
- The performance panel shows goodput in MB/s for download-heavy windows and marks a fast-link hold in the controller state.

## [1.7.1] - 2026-09-12

### Changed

- Results appear one at a time in their sorted position the moment they resolve, instead of arriving in batches held behind request order — a single slow scoped package no longer stalls the list or leaves it blank. Once you have started navigating, the cursor stays on the package you were looking at as rows insert above it, and an open info modal moves with it ([#116](https://github.com/donfear/inup/pull/116)).
- Only the rows that changed are repainted, with background updates coalesced into one frame, so the list no longer flickers while it loads ([#116](https://github.com/donfear/inup/pull/116)).
- The performance panel reports registry latency — average, p95 and slowest — in place of per-batch timings ([#116](https://github.com/donfear/inup/pull/116)).
- Performance records written by `INUP_PERF=1` moved to schema 2: the `firstBatch` phase is now `firstResult`, and `config.batchSize` is gone ([#116](https://github.com/donfear/inup/pull/116)).

## [1.7.0] - 2026-08-18

*Windows gets the same care as macOS and Linux.*

### Fixed

- `package.json` files written with CRLF line endings keep them. An upgrade that rewrote the file previously converted the whole thing to LF, turning a one-line version change into a full-file diff for anyone on Windows ([#108](https://github.com/donfear/inup/pull/108)).
- The upgrade log shows the project directory instead of the full `package.json` path on Windows, where the path was trimmed by a hardcoded `/package.json` replacement that never matched a backslash path ([#108](https://github.com/donfear/inup/pull/108)).
- CRLF line endings in release notes fetched from GitHub no longer jump the cursor to column zero mid-render, which scrambled the changelog modal ([#108](https://github.com/donfear/inup/pull/108)).

## [1.6.11] - 2026-07-29

*Prerelease channels finally behave.*

### Changed

- Version columns size themselves to the terminal and truncate in the middle, so long prerelease versions no longer wrap a row ([#102](https://github.com/donfear/inup/pull/102)).

### Fixed

- Dependencies pinned to a prerelease (`1.0.0-beta.2`) never saw newer prereleases: prereleases were dropped while parsing the registry response, and the tag was stripped during comparison. Prerelease installs now see newer prereleases and the eventual stable release; stable installs are still never offered a prerelease ([#102](https://github.com/donfear/inup/pull/102)).
- Upgrading a prerelease writes the full range (`^1.0.0-rc.3`) instead of silently collapsing it to `^1.0.0` ([#102](https://github.com/donfear/inup/pull/102)).

## [1.6.10] - 2026-07-27

### Added

- `ignoreMajor` in `.inuprc` — package names or globs, same syntax as `ignore`, whose major updates are never offered while their in-range minor and patch updates still surface. A package whose only update is a major one counts as up to date instead of nagging forever. Honored everywhere, including `--json` (where the entry carries `majorIgnored: true`), `--check` and `--apply --target latest` ([#100](https://github.com/donfear/inup/pull/100)).
- `--init` writes a commented `.inuprc` template into the current directory, documenting `ignore`, `ignoreMajor`, `exclude`, `scanDirs`, the peer and optional vulnerability display options, and `concurrency`. It asks before overwriting an existing config — and in CI, or with no terminal to ask in, refuses rather than clobbering it — then points out when an older config under a different name is now shadowed by `.inuprc` ([#101](https://github.com/donfear/inup/pull/101)).

### Changed

- Project config files (`.inuprc`, `.inuprc.json`, `inup.config.json`) may now contain `//` and `/* */` comments ([#101](https://github.com/donfear/inup/pull/101)).

## [1.6.9] - 2026-07-22

*inup learns how much your connection can take.*

### Added

- `--concurrency <n>` pins registry-fetch parallelism between 1 and 24 and turns off the automatic ramping, for slow or metered connections. The same value can live in `.inuprc` ([#96](https://github.com/donfear/inup/pull/96)).

### Changed

- Parallelism is learned per network rather than fixed. inup measures throughput as it fetches and settles on the level the link actually sustains, instead of holding 24 sockets open on a connection that can't feed them, and remembers that profile for a week so the next run starts warm. The loading line notes "slow connection, reduced parallelism" when it kicks in, and the performance panel reports the controller's state and last measured throughput ([#96](https://github.com/donfear/inup/pull/96)).
- Escape hatches, in order of precedence: `--concurrency`, then `.inuprc`, then the learned profile, then the cold default. `INUP_CONTROLLER=aimd` selects the previous controller and `INUP_NET_PROFILE=0` stops the profile being read or written ([#96](https://github.com/donfear/inup/pull/96)).

## [1.6.8] - 2026-07-07

### Added

- A [website](https://donfear.github.io/inup/) with documentation, release notes and package-manager comparisons ([#88](https://github.com/donfear/inup/pull/88)).

### Fixed

- `--target patch` behaved exactly like `--target minor`, so a patch-only policy could silently apply minor bumps. It now takes the highest patch within the current `major.minor` and skips packages whose only update crosses a minor boundary ([#83](https://github.com/donfear/inup/pull/83)).
- `npm:` aliases and `git:`, `git+*` and `http(s):` specifiers are skipped instead of being looked up as registry packages — previously they could be offered a nonsense upgrade that replaced the original specifier on write ([#84](https://github.com/donfear/inup/pull/84)).

## [1.6.7] - 2026-07-04

*Private registries and pnpm catalogs — the two things that made inup unusable at work.*

### Added

- Private registry support. Registries and credentials are resolved through the npm config chain — project, user and global `.npmrc` plus `npm_config_*` environment variables — via `registry-auth-token`, covering scoped registries, `_authToken`, `username`/`_password`, legacy `_auth` and `${ENV_VAR}` expansion. Download counts are not requested for packages that resolve to a non-public registry, so private names aren't sent to `api.npmjs.org` ([#74](https://github.com/donfear/inup/pull/74)).
- pnpm catalog support. `catalog:` dependencies resolve against the nearest `pnpm-workspace.yaml`, appear as a single deduplicated row marked `[C]`, and upgrades are written back into `pnpm-workspace.yaml` with its comments and key order intact. The info modal names the catalog and which workspace packages use it, and `--json` entries gained a `catalog` field ([#75](https://github.com/donfear/inup/pull/75)).

### Changed

- `GITHUB_TOKEN` or `GH_TOKEN`, when set, is used for changelog lookups, raising the GitHub API allowance from 60 to 5,000 requests per hour ([#76](https://github.com/donfear/inup/pull/76)).
- Faster startup: the self-update check queries the registry directly instead of spawning `npm view`, and the request cache moved to the per-OS cache directory so it survives reboots and temp-directory sweeps ([#76](https://github.com/donfear/inup/pull/76)).

### Fixed

- All terminal text — package names, descriptions and fetched release notes — is measured by display width, so CJK characters, emoji and combining marks no longer misalign or overflow the columns ([#77](https://github.com/donfear/inup/pull/77)).

## [1.6.4] - 2026-06-30

### Fixed

- GitHub Action: the pull request body listed the same upgrade once per workspace and dependency type. Identical upgrades now collapse into a single row, with the summary line reporting both the unique count and the total across workspaces.

## [1.6.3] - 2026-06-30

*From "a tool you run" to "a job that runs itself."*

### Added

- `--apply` writes the upgrades and runs the install with no interactive step, honoring the `ignore` and `exclude` rules from `.inuprc`. `--target <level>` decides how far it goes: `minor` (in-range, the default), `patch`, or `latest` (majors included). Paired with `--json`, install output is routed to stderr so stdout stays valid JSON for whatever is parsing it. Note that `patch` did not actually behave differently from `minor` until 1.6.8 ([#67](https://github.com/donfear/inup/pull/67)).
- A GitHub Action, `donfear/inup@v1`. Point it at a repository on a schedule and it opens one rolling pull request with the upgrades and a per-package digest of which advisories they fix — later runs update that same PR instead of piling up new ones. Inputs cover `target`, `directory`, `package-manager`, `node-version`, `inup-version`, `pr-branch`, `pr-title`, `commit-message`, `base`, `labels`, `token`, `committer` and `author`; it reports `outdated`, `vulnerable` and `pull-request-number` back to the workflow ([#67](https://github.com/donfear/inup/pull/67), [#69](https://github.com/donfear/inup/pull/69)).
- The Action validates its `target` and `package-manager` inputs up front, enables Corepack and forwards the package manager to inup so the lockfile is regenerated by the right tool, and tracks a floating `v1` tag so pinning to `@v1` picks up fixes ([#69](https://github.com/donfear/inup/pull/69)).

## [1.6.1] - 2026-06-30

### Added

- `INUP_PERF=1` writes a self-contained JSON record of a run's timings, with `INUP_PERF_DIR` to collect records from several runs in one place ([#64](https://github.com/donfear/inup/pull/64)).

### Changed

- Registry fetching adapts its concurrency to the connection, backing off when the registry returns 429 or 503 rather than holding a fixed level of parallelism. `INUP_ADAPTIVE=0` restores the fixed pool ([#64](https://github.com/donfear/inup/pull/64)).
- Repeat runs revalidate cached responses with ETags instead of refetching them in full ([#64](https://github.com/donfear/inup/pull/64)).

### Removed

- The persistent on-disk package cache, replaced by ETag revalidation — results are always current, without paying for a full refetch ([#64](https://github.com/donfear/inup/pull/64)).

## [1.6.0] - 2026-06-01

*inup becomes a program, not just a terminal UI.*

### Added

- Headless mode. `--json` prints a machine-readable report — stdout carries only JSON, progress and warnings go to stderr — and `-c, --check` exits non-zero when updates exist. Both are read-only. Headless turns itself on when stdout isn't a terminal or `$CI` is set, and a piped run with neither flag prints a plain line-based report instead of escape codes. Exit codes: `0` up to date, `1` updates available (with `--check`), `2` error ([#57](https://github.com/donfear/inup/pull/57), [#58](https://github.com/donfear/inup/pull/58)).
- The JSON report answers the question that actually matters about a vulnerability: whether upgrading fixes it. Every advisory carries `fixedByRange` and `fixedByLatest`, rolled up to the same verdict per package, next to `schemaVersion`, a `summary` with the vulnerable count, and per-package `deprecated` and `enginesNode` ([#58](https://github.com/donfear/inup/pull/58)).
- Deprecation and engine warnings, read from data inup already fetches, so they cost no extra requests. Packages carry `[DEPR]` and `[ENG]` badges in the list, with the npm deprecation message and the declared `engines.node` spelled out in the info modal ([#49](https://github.com/donfear/inup/pull/49)).
- `--save-exact` writes bare versions instead of preserving the existing `^` or `~` prefix ([#48](https://github.com/donfear/inup/pull/48)).
- `--no-color`, which also honors `NO_COLOR` and `FORCE_COLOR` ([#48](https://github.com/donfear/inup/pull/48)).
- `scanDirs` in `.inuprc` re-includes directories that are skipped by default (`node_modules`, `dist`, `build`, `lib`, …). A skipped `lib`, `es`, `esm` or `cjs` directory that contains a `package.json` is now named in a warning, rather than vanishing silently and leaving you wondering where your package went ([#48](https://github.com/donfear/inup/pull/48)).
- Bun's text lockfile `bun.lock` is detected alongside the binary `bun.lockb` ([#48](https://github.com/donfear/inup/pull/48)).

### Changed

- Version data comes from the npm registry only; the jsDelivr layer was removed. When retries are exhausted a package is reported unavailable rather than served from stale data ([#49](https://github.com/donfear/inup/pull/49)).

### Fixed

- `package.json` formatting survives an upgrade: the original indent unit (tabs, two or four spaces) and the presence or absence of a trailing newline are preserved, and the file is left untouched when the result would be byte-identical ([#56](https://github.com/donfear/inup/pull/56)).

## [1.5.6] - 2026-05-30

*The documented keymap becomes the real keymap.*

### Added

- `?` opens a categorized, scrollable overlay of every keyboard shortcut ([#47](https://github.com/donfear/inup/pull/47)).
- `Space` toggles the highlighted package, `g` and `G` jump to the first and last rows, and `j`/`k` work as `↓`/`↑` ([#47](https://github.com/donfear/inup/pull/47)).

### Changed

- Filter state — the `d`/`p`/`o` dependency-type toggles and the vulnerable-only view — persists between sessions, in the same config file as your theme ([#47](https://github.com/donfear/inup/pull/47)).
- A single keymap now drives input handling, the help overlay, the footer hints and the README's key table, so the documented shortcuts can no longer drift from the real ones ([#47](https://github.com/donfear/inup/pull/47)).

## [1.5.5] - 2026-05-16

### Changed

- Brand-colored header and theme-colored package names, with clearer navigation hints in modals ([#42](https://github.com/donfear/inup/pull/42)).

### Fixed

- Interrupting inup left the terminal in the alternate screen with the cursor hidden and raw mode on. The terminal is now restored on normal exit, on Ctrl+C, on SIGINT/SIGTERM and after a crash ([#39](https://github.com/donfear/inup/pull/39)).

## [1.5.3] - 2026-04-20

### Added

- A "Used by" tab in the package info modal, reached with `Tab`, listing which workspace `package.json` files depend on the package ([#36](https://github.com/donfear/inup/pull/36)).

### Changed

- Results stream in batches of 10 rather than 25, with a global cap on in-flight requests, so the first rows appear sooner on a slow connection ([#37](https://github.com/donfear/inup/pull/37)).

## [1.5.2] - 2026-04-19

### Added

- `!` opens a performance panel showing phases, counts, per-batch timings, failed packages and the detected package manager ([#34](https://github.com/donfear/inup/pull/34)).

### Changed

- The npm registry client moved onto an undici connection pool too, cutting per-request overhead ([#35](https://github.com/donfear/inup/pull/35)).

## [1.5.1] - 2026-04-15

### Added

- A dirty git working tree is detected before upgrading and confirmed with a prompt that defaults to declining, so upgrades don't land on top of uncommitted work ([#31](https://github.com/donfear/inup/pull/31)).

## [1.5.0] - 2026-04-14

*Enough context to judge an upgrade before you take it.*

### Added

- Vulnerability audit, against the same npm advisory API that `npm audit` uses. Affected packages carry `[CRIT]`, `[HIGH]`, `[MOD]`, `[LOW]` or `[INFO]` badges in the list, with the advisories and their links in the info modal. It runs in the background while you browse, deduplicated per package, and `s` re-runs it on demand ([#27](https://github.com/donfear/inup/pull/27)).
- Release notes in the info modal (`i`), so you can read what changed without leaving the terminal. They come from the GitHub release page, falling back to the Releases API, then the repository's own `CHANGELOG.md`, and finally the published package's. One version is shown at a time, with `←` and `→` stepping through the releases between yours and the latest ([#29](https://github.com/donfear/inup/pull/29), [#30](https://github.com/donfear/inup/pull/30)).

## [1.4.12] - 2026-03-19

### Fixed

- When jsDelivr had no manifest for an exact version, that version resolved to nothing at all. The npm registry is now used as the fallback ([#26](https://github.com/donfear/inup/pull/26)).

## [1.4.11] - 2026-03-19

### Changed

- The npm registry is the primary source of version data, with jsDelivr demoted to a fallback for exact-version manifests ([#24](https://github.com/donfear/inup/pull/24)).
- Packages stream into the list as they load, and concurrent requests for the same package are deduplicated ([#25](https://github.com/donfear/inup/pull/25)).

### Removed

- The persistent disk cache added in 1.4.5 is no longer wired up, in favor of fresh-by-default results ([#25](https://github.com/donfear/inup/pull/25)).

## [1.4.10] - 2026-03-18

### Added

- `--max-depth <number>` bounds how deep the workspace scan descends, defaulting to `10` ([#21](https://github.com/donfear/inup/pull/21)).

### Changed

- Directory scanning runs in parallel, so large monorepos start faster ([#21](https://github.com/donfear/inup/pull/21)).

## [1.4.9] - 2026-03-17

### Fixed

- Upgrades re-derived a dependency's section by looking it up by name, so peer and optional dependencies could be written into the wrong part of `package.json` — or dropped entirely when the lookup missed ([#20](https://github.com/donfear/inup/pull/20)).

## [1.4.8] - 2026-02-19

### Fixed

- Scroll position and navigation state were computed from the wrong item count, so the selected package could scroll out of view — on resize, and when leaving a search filter ([#18](https://github.com/donfear/inup/pull/18)).

## [1.4.7] - 2026-02-17

### Added

- `--debug` (or `INUP_DEBUG=1`) writes a verbose log to a dated file for troubleshooting ([#17](https://github.com/donfear/inup/pull/17)).

### Changed

- Shorter request timeouts with retry and cache warming, so a single unresponsive package no longer holds up the run ([#17](https://github.com/donfear/inup/pull/17)).

## [1.4.6] - 2026-02-05

### Added

- `gruvbox`, `solarized` and `github` themes, bringing the built-in set to ten ([#15](https://github.com/donfear/inup/pull/15)).

## [1.4.5] - 2026-02-04

### Added

- `-i, --ignore <packages>` skips packages by name or glob (`@babel/*`, `eslint-*`), and the same list can live in a project config file — `.inuprc`, `.inuprc.json` or `inup.config.json` — where it merges with anything passed on the command line ([#13](https://github.com/donfear/inup/pull/13)).
- A persistent on-disk cache for registry data, kept in the per-OS cache directory with a 24-hour lifetime, making repeat runs in the same project near-instant ([#14](https://github.com/donfear/inup/pull/14)).

## [1.4.4] - 2026-01-30

### Changed

- Packages appear as they resolve rather than all at once when the batch finishes ([#12](https://github.com/donfear/inup/pull/12)).

## [1.4.3] - 2026-01-29

### Added

- `d`, `p` and `o` toggle dev, peer and optional dependencies in the list, which now carry `[D]`, `[P]` and `[O]` badges ([#10](https://github.com/donfear/inup/pull/10)).

### Changed

- jsDelivr misses are collected into a single npm fallback request rather than one per package ([#11](https://github.com/donfear/inup/pull/11)).

### Removed

- **Breaking:** `-p, --peer` and `-o, --optional`. Every dependency type is loaded now and toggled from the UI instead ([#10](https://github.com/donfear/inup/pull/10)).

## [1.4.2] - 2026-01-28

### Added

- Themes. `t` opens a selector offering `default`, `catppuccin`, `dracula`, `vsc`, `monokai`, `tokyonight` and `onedark`; the choice is remembered in the per-OS config directory ([#6](https://github.com/donfear/inup/pull/6)).

### Changed

- Navigation stops at the ends of the list instead of wrapping around to the other end ([#6](https://github.com/donfear/inup/pull/6)).
- The layout adapts to the terminal width, truncating long names in the middle instead of overflowing ([#6](https://github.com/donfear/inup/pull/6)).

## [1.4.1] - 2026-01-27

### Added

- `/` starts a search filter — type to narrow the list by name, with the query and match count in the header, and `Esc` to exit ([#5](https://github.com/donfear/inup/pull/5)).

### Changed

- Smoother keyboard navigation: the list scrolls a row at a time instead of jumping ([#4](https://github.com/donfear/inup/pull/4)).

### Fixed

- Patch updates within the same `major.minor` were not detected ([#2](https://github.com/donfear/inup/pull/2)).
- The terminal cursor stayed visible on top of the interactive UI ([#3](https://github.com/donfear/inup/pull/3)).

## [1.4.0] - 2026-01-27

*`pnpm-upgrade-interactive` becomes `inup`, and stops being about pnpm.*

### Added

- npm, yarn, pnpm and bun are all supported. The package manager is read from the `packageManager` field, or failing that the lockfile (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`), shown in the UI, and used to run the matching install after an upgrade. `--package-manager <name>` overrides the detection, and an undetectable project falls back to npm with a warning rather than guessing silently.

### Changed

- **Breaking:** the project is now `inup`. Both the package and the command were renamed from `pnpm-upgrade-interactive` — install with `npm install -g inup` and run `inup`.

## [1.3.8] - 2026-01-24

### Changed

- Faster loading, with redundant progress output and duplicated changelog metadata caching removed ([#10](https://github.com/donfear/pnpm-upgrade-interactive/pull/10)).

## [1.3.6] - 2026-01-24

### Changed

- Version lookups query the npm registry over HTTP instead of shelling out to the package manager, with in-memory caching and concurrent requests — substantially faster on projects with many dependencies ([#8](https://github.com/donfear/pnpm-upgrade-interactive/pull/8)).

## [1.3.4] - 2026-01-23

### Added

- Workspace scanning gained a depth limit, symlink-cycle protection and progress reporting ([#6](https://github.com/donfear/pnpm-upgrade-interactive/pull/6)).

### Fixed

- Scrolling jumped to the wrong position once the list outgrew the viewport ([#6](https://github.com/donfear/pnpm-upgrade-interactive/pull/6)).

## [1.3.3] - 2026-01-22

### Added

- An upgrade summary before confirmation: how many packages, how many `package.json` files they touch, and how many are in-range versus latest-version picks.

### Fixed

- The CLI registered itself as `pnpm-aupgrade-interactive`, so its own help output advertised a command that didn't exist.

## [1.3.1] - 2026-01-21

### Added

- The header states which dependency types are currently on display.
- After a run, inup checks whether a newer version of itself is available and prints the right command to update it.

### Changed

- **Breaking:** the list no longer groups packages by dependency type. Everything appears in one flat list, filtered by the options you passed.

## [1.2.0] - 2026-01-21

### Added

- A package info modal, opened with `i` and closed with `Esc`, showing the description, author, license, download counts and project links ([#4](https://github.com/donfear/pnpm-upgrade-interactive/pull/4)).

### Changed

- **Breaking:** `--include-peer-deps` and `--include-optional-deps` are now `-p, --peer` and `-o, --optional`.
- `--version` reports the installed package's version rather than a hardcoded string.

### Removed

- **Breaking:** `--dry-run`.

## [1.1.0] - 2025-11-17

### Added

- `--include-peer-deps` and `--include-optional-deps` bring those dependency types into the scan; both are off by default ([#1](https://github.com/donfear/pnpm-upgrade-interactive/pull/1)).

## [1.0.5] - 2025-09-29

*`yarn upgrade-interactive`, for a project that isn't using yarn.*

### Added

- Initial release, as `pnpm-upgrade-interactive`: find every `package.json` in a pnpm workspace, ask `pnpm view` for newer versions, pick what to upgrade from an interactive list, and have `pnpm install` run for you afterwards. Built for monorepos, where the alternative is opening a dozen files by hand.

[Unreleased]: https://github.com/donfear/inup/compare/v1.9.4...HEAD
[1.9.4]: https://github.com/donfear/inup/compare/v1.9.3...v1.9.4
[1.9.3]: https://github.com/donfear/inup/compare/v1.9.2...v1.9.3
[1.9.2]: https://github.com/donfear/inup/compare/v1.9.1...v1.9.2
[1.9.1]: https://github.com/donfear/inup/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/donfear/inup/compare/v1.8.8...v1.9.0
[1.8.8]: https://github.com/donfear/inup/compare/v1.8.7...v1.8.8
[1.8.7]: https://github.com/donfear/inup/compare/v1.8.6...v1.8.7
[1.8.6]: https://github.com/donfear/inup/compare/v1.8.5...v1.8.6
[1.8.5]: https://github.com/donfear/inup/compare/v1.8.4...v1.8.5
[1.8.4]: https://github.com/donfear/inup/compare/v1.8.3...v1.8.4
[1.8.2]: https://github.com/donfear/inup/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/donfear/inup/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/donfear/inup/compare/v1.7.3...v1.8.0
[1.7.3]: https://github.com/donfear/inup/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/donfear/inup/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/donfear/inup/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/donfear/inup/compare/v1.6.11...v1.7.0
[1.6.11]: https://github.com/donfear/inup/compare/v1.6.10...v1.6.11
[1.6.10]: https://github.com/donfear/inup/compare/v1.6.9...v1.6.10
[1.6.9]: https://github.com/donfear/inup/compare/v1.6.8...v1.6.9
[1.6.8]: https://github.com/donfear/inup/compare/v1.6.7...v1.6.8
[1.6.7]: https://github.com/donfear/inup/compare/v1.6.6...v1.6.7
[1.6.4]: https://github.com/donfear/inup/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/donfear/inup/compare/v1.6.2...v1.6.3
[1.6.1]: https://github.com/donfear/inup/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/donfear/inup/compare/v1.5.6...v1.6.0
[1.5.6]: https://github.com/donfear/inup/compare/v1.5.5...v1.5.6
[1.5.5]: https://github.com/donfear/inup/compare/v1.5.4...v1.5.5
[1.5.3]: https://github.com/donfear/inup/compare/v1.5.2...v1.5.3
[1.5.2]: https://github.com/donfear/inup/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/donfear/inup/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/donfear/inup/compare/v1.4.12...v1.5.0
[1.4.12]: https://github.com/donfear/inup/compare/v1.4.11...v1.4.12
[1.4.11]: https://github.com/donfear/inup/compare/v1.4.10...v1.4.11
[1.4.10]: https://github.com/donfear/inup/compare/v1.4.9...v1.4.10
[1.4.9]: https://github.com/donfear/inup/compare/v1.4.8...v1.4.9
[1.4.8]: https://github.com/donfear/inup/compare/v1.4.7...v1.4.8
[1.4.7]: https://github.com/donfear/inup/compare/v1.4.6...v1.4.7
[1.4.6]: https://github.com/donfear/inup/compare/v1.4.5...v1.4.6
[1.4.5]: https://github.com/donfear/inup/compare/v1.4.4...v1.4.5
[1.4.4]: https://github.com/donfear/inup/compare/v1.4.3...v1.4.4
[1.4.3]: https://github.com/donfear/inup/compare/v1.4.2...v1.4.3
[1.4.2]: https://github.com/donfear/inup/compare/v1.4.1...v1.4.2
[1.4.1]: https://github.com/donfear/inup/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/donfear/inup/compare/v1.3.8...v1.4.0
[1.3.8]: https://github.com/donfear/inup/compare/v1.3.7...v1.3.8
[1.3.6]: https://github.com/donfear/inup/compare/v1.3.5...v1.3.6
[1.3.4]: https://github.com/donfear/inup/compare/v1.3.3...v1.3.4
[1.3.3]: https://github.com/donfear/inup/compare/v1.3.2...v1.3.3
[1.3.1]: https://github.com/donfear/inup/compare/v1.2.1...v1.3.1
[1.2.0]: https://github.com/donfear/inup/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/donfear/inup/compare/v1.0.6...v1.1.0
[1.0.5]: https://github.com/donfear/inup/releases/tag/v1.0.5

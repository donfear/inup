# JSON report schema

`inup --json` prints one JSON document to stdout and exits — read-only, never writing `package.json` or the lockfile. This page is the field-by-field reference for that document; for when to use it and the surrounding `--check` / `--apply` flags, see [CI & scripting](ci.md).

The payload carries a `schemaVersion` so scripts and agents can pin to a known shape. Only the fields documented here are part of the contract; treat anything else as internal.

The same contract as a JSON Schema: [`report-schema.json`](../../report-schema.json). It ships in the npm package, so you can validate against `node_modules/inup/report-schema.json` or `https://cdn.jsdelivr.net/npm/inup@1/report-schema.json`. It lets unknown fields through, because new ones may be added without a `schemaVersion` bump.

## Top level

```ts
{
  schemaVersion: number   // bumped only on a breaking shape change (currently 2)
  summary: {
    total: number         // packages scanned
    outdated: number      // packages with an available update
    major: number         // of the outdated, how many have a `latest` beyond the in-range target
    vulnerable: number | null // of the scanned, how many have ≥1 known advisory, with an update or without one; null with --no-audit, or when none could be audited (not checked)
    heldFixes: number | null  // UNIQUE packages with a known advisory whose fix the cooldown holds back; null whenever `vulnerable` is
    auditFailed: number   // UNIQUE packages whose registry did not answer the advisory request
    heldByCooldown: number // UNIQUE packages with a withheld version (0 when the cooldown is off)
    failed: number        // UNIQUE packages whose registry lookup failed
    unreadable: number    // package.json files, and the catalogs' pnpm-workspace.yaml, that could not be read
    unreadableFolders: number // folders that could not be opened
    skipped: number       // declarations not checked because of what they say (the entries of `skipped`)
    applied: number       // of the outdated, how many --apply wrote (0 without --apply)
  }
  outdated: PackageEntry[]
  heldByCooldown: CooldownHold[]  // every withheld package, outdated or not
  notOffered: NotOffered[]        // newer versions inup leaves out for another reason: above the `latest` tag, deprecated or a prerelease
  vulnerableWithoutUpdate: VulnerableWithoutUpdate[] // every vulnerable package with nothing to upgrade to
  failed: FailedLookup[]          // every dependency inup could not look up
  unaudited: UnauditedRegistry[]  // every registry that did not answer the advisory request
  unreadable: UnreadableManifest[] // every package.json inup could not read, and the pnpm-workspace.yaml with the catalogs
  unreadableFolders: UnreadableFolder[] // every folder inup could not open
  skipped: Skipped[]              // every declaration inup did not check because of what it says
  ignored: string[]               // declared packages the `ignore` list leaves out: neither updates nor vulnerabilities were looked up
  notInstalled?: NotInstalled[]   // present only with --apply: the files it wrote without running an install
  cooldown?: {                    // present only when a cooldown was configured
    minimumReleaseAge: number     // the window in effect, in minutes
    source: string                // where it was set: "--minimum-release-age", "the inup config file", or the package manager's file (e.g. "pnpm-workspace.yaml")
    publishTimesAvailable: boolean // false = the registry exposed no `time`; the cooldown did nothing
  }
  changelogs?: ReleaseHistory[]   // present only with --changelog
}
```

### Order

Two runs on an unchanged project, with the same answers from the registry, give the same bytes. The
lists of packages go by name (scoped packages first, by the rules of English on every machine), and
the entries of one package by declared version, lowest first; equal versions by dependency type,
catalog and path.

### Checking that the cooldown actually ran

`minimumReleaseAge` fails open: a version with no parsable publish time stays eligible, so a
registry that doesn't expose `time` produces an empty `heldByCooldown` — byte-identical to
"every version is old enough". Gate on `cooldown.publishTimesAvailable`, not on the array being
empty, or an inert control reads as a passing check. inup also writes a warning to stderr in that
case, leaving stdout a pure JSON document.

```bash
inup --json --minimum-release-age 10080 \
  | jq -e '.cooldown.publishTimesAvailable' > /dev/null \
  || echo 'cooldown did not run — registry has no publish times'
```

**Changed in schemaVersion 2.** `summary.heldByCooldown`, the top-level `heldByCooldown` array
and the optional `cooldown` block were added, along with the optional `heldByCooldown` field on
`PackageEntry`. Nothing was removed or renamed, so a `schemaVersion: 1` consumer keeps working.

`summary.failed` and the top-level `failed` array were added later without a bump, because they
are additions only. So were `summary.auditFailed` and the optional `auditFailed` field on
`PackageEntry`, the `unreadable` array with `summary.unreadable`, `applied` with
`summary.applied`, `installFailed` and `changelogs`, and then `summary.heldFixes`, `heldFix` on
`Vulnerability`, and `current`, `vulnerability` and `auditFailed` on the top-level `heldByCooldown`
entries, and the `vulnerableWithoutUpdate`, `unaudited` and `ignored` arrays, `installed` and
`advisoriesByVersion`, `fixUnknown` on `Vulnerability`, `notOffered` with `notOfferedFix`,
`notInstalled`, and the `skipped` and `unreadableFolders` arrays with their counts in `summary`. Since
those, `summary.vulnerable` and
`summary.auditFailed` cover every scanned package, not only the outdated. To count the outdated
ones that are vulnerable, use `[.outdated[] | select(.vulnerability)] | length`.

### With `--apply`

The report describes what the run found before it wrote anything, and marks what it then did with
each entry. `applied` holds the specifier it wrote. An entry without it was left as it was:
`heldByPatch` or `revertedByVerify` says why, otherwise the `--target` didn't reach its update or it
is a peer range.

```bash
inup --apply --json | jq -r '.outdated[] | select(.applied) | "\(.name) \(.current) -> \(.applied)"'
```

When the install fails, inup prints no report: it exits `2` and names the directories that still
need an install.

### Security fixes held back by the cooldown

A package whose only fix is still inside the cooldown is not in `outdated`: there is nothing to
upgrade to yet. It is in the top-level `heldByCooldown`, with its `vulnerability`, and the version
that fixes it is in `vulnerability.heldFix`. inup never applies that version by itself.
`heldFix.takeEarly` says what to change to get it now, and `--check` exits `1` until the fix is in.

```bash
inup --json | jq -r '.heldByCooldown[] | select(.vulnerability.heldFix)
  | "\(.name) \(.current): \(.vulnerability.heldFix | .version + ", " + .takeEarly)"'
```

After `--apply --target latest` there is no `heldFix` for a package whose new major has the fix.

### A vulnerable version that is itself inside the cooldown

`installedInCooldown` on a [`VulnerableWithoutUpdate`](#vulnerablewithoutupdate) entry means that the
vulnerable version came out within the cooldown. Without a `heldFix` it may be a bad release: no
newer version on offer fixes it, but an older one may be safe. inup never goes back to one by itself.
`--check` exits `1` for those.

```bash
inup --json | jq -r '.vulnerableWithoutUpdate[] | select(.installedInCooldown)
  | "\(.name) \(.current): \(.installedInCooldown.ageMinutes) minutes old"'
```

### When the advisory request fails

Advisories are requested from the registry that serves each package. If one registry can't
answer (it is down, or has no advisory endpoint, like many private registries), only its own
packages go unaudited: `unaudited` has the registry, the reason and the names of all its packages,
every outdated or held one carries `auditFailed: true`, and the other registries' advisories are
kept. So does a registry that redirects the request with 301, 302 or 303: what follows such a redirect
is a request without the list of packages. A package with `auditFailed` and no `vulnerability` was **not checked** — it is not known to
be clean. `summary.vulnerable` counts the packages that were checked, and is `null` when none of them
could be. inup also writes a warning to stderr naming each registry that failed.

The first request is about the declared version of every package. When one of them is vulnerable,
inup asks again, about the installed and the newer versions of those, because a registry only answers
for the versions it is asked about: `<1.2.0` in an answer doesn't mean that `1.3.0` is safe. When a
later request fails, the vulnerability is still reported, with `fixUnknown: true`. An answer with
status 200 that is no list of advisories, such as `{"error": "…"}`, is a failed request too. A registry that
closes a kept connection just as a request goes out hasn't failed it: inup asks again, unless a proxy
variable such as `HTTPS_PROXY` is set.

A first run sends the second question once it has looked those packages up. A later run of the same
project sends it at the start, so that it rarely waits for the answer. For this, inup keeps the
question in its cache: package names and versions, and a hash that tells their registry from others,
never an address or an answer.

## `VulnerableWithoutUpdate`

A package with a known vulnerability that is not in `outdated`, because there is nothing to upgrade
to. One entry per file that declares it, like `outdated`. A vulnerability that nothing can be done
about doesn't make `--check` exit `1`; one whose fix the cooldown holds back does, and so does one
with `installedInCooldown`.

| Field | Type | Notes |
| --- | --- | --- |
| `name`, `current`, `type`, `packageJsonPath`, `catalog` | | As on `PackageEntry`. |
| `latest` | `string` | The newest version that inup offers, or with a cooldown the newest one old enough, which can be older than `current`. `"unknown"` when the lookup failed. |
| `reason` | `string` | What keeps the fix away. `noFix`: no newer version has it, prereleases aside, because the registry says nothing about those. `ignoreMajor`: `latest` has it, and [`ignoreMajor`](configuration.md#ignoremajor) holds that back. `heldByCooldown`: `vulnerability.heldFix` has it. `ignoreMajorAndCooldown`: `vulnerability.ignoredFix` has it, and both hold it back. `notOffered`: `vulnerability.notOfferedFix` has it, and inup [doesn't offer](#notoffered) that version. `notChecked`: unknown, because the registry didn't answer. |
| `installed`, `advisoriesByVersion`, `heldByCooldown`, `notOffered` | | As on `PackageEntry`. |
| `installedInCooldown` | `object?` | Present when the declared version, the lowest `current` allows, is itself inside the cooldown: its `publishedAt`, `ageMinutes` and `eligibleInMinutes`, as on [`CooldownHold`](#cooldownhold). |
| `vulnerability` | `Vulnerability` | The advisories. |

```bash
inup --json | jq -r '.vulnerableWithoutUpdate[]
  | "\(.name) \(.current): \(.vulnerability.highestSeverity), \(.reason)"'
```

## `UnauditedRegistry`

| Field | Type | Notes |
| --- | --- | --- |
| `registry` | `string \| null` | Its scheme, host and port, such as `https://npm.example.com`. Never the path or credentials, because either may hold a token. Where a variable of the npm config gave the address, words that name the setting and its file instead, so that no report prints what the variable holds. `null` when the npm config names no usable registry for the packages. |
| `reason` | `string` | What went wrong, such as `API returned HTTP 503`. |
| `packages` | `string[]` | The names of the packages that were not checked. |

## `PackageEntry`

One entry per outdated package.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. |
| `current` | `string` | Raw specifier from `package.json`, including the `^`/`~` prefix. |
| `range` | `string` | The in-range target: the newest version `current`'s operator allows (`^0.2.3` → newest `0.2.x`, `~1.2.3` → newest `1.2.x`). An exact version and `>=` go as far as `^` would ([full rule](ci.md#--apply)). Equal to `current` when nothing newer is in range. |
| `latest` | `string` | The newest version that inup offers: at most the one the registry's `latest` tag is on, and not a deprecated one while another fits ([full rule](ci.md#which-versions-are-offered)). With a cooldown, the newest one old enough. |
| `type` | `string` | One of `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`. `--apply` never writes `peerDependencies` entries; they are reported only. A pnpm catalog entry is one only when every package that uses it has it there. |
| `packageJsonPath` | `string` | Absolute path of the file the range is declared in — `pnpm-workspace.yaml` for catalog entries. |
| `catalog` | `string?` | Present only for pnpm catalog entries: the catalog name (`default` or a named catalog). |
| `hasMajorUpdate` | `boolean` | `true` when `latest` is newer than `range` — an update the in-range target doesn't reach: a new major, below `1.0.0` a new `0.y` (or `0.0.z`), or, for `~x.y.z` only, a new minor, which isn't breaking. |
| `installed` | `string?` | Only for vulnerable packages: the version that is installed for this manifest when the run ended, so after `--apply` the one it installed. It is the one in `node_modules` or, with Yarn Plug'n'Play, in `yarn.lock`. `overrides` and `resolutions` can make it another one than `applied` asks for. For a catalog entry, the version that every scanned `package.json` using it has. A copy in a directory above counts only up to where the project is installed, which is the root of its workspace or else the manifest's directory, and only when `current` (or `applied`) allows it or the package manager linked the manifest's package in the root's `node_modules`. Absent when it isn't installed, not everywhere the same, or can't be told: with pnpm's hoisted linker when an override keeps another version, with Yarn 2, and with Plug'n'Play when `resolutions` leave more than one version in `yarn.lock`. |
| `advisoriesByVersion` | `object?` | Only for vulnerable packages: the known advisories of `installed`, `range`, `latest`, what `--apply` wrote, `heldFix`, `ignoredFix`, `notOfferedFix`, the stable versions in `notOffered` and the newest version there is, by version number. An empty list means that the registry was asked and knows of none. A version that is missing was not checked. The entries are like [`Advisory`](#advisory), without `fixedByRange` and `fixedByLatest`. |
| `majorIgnored` | `true?` | Present only when [`ignoreMajor`](configuration.md#ignoremajor) suppresses a newer major. `hasMajorUpdate` is then `false`, and `--apply` stays in range even with `--target latest`. |
| `deprecated` | `string?` | npm deprecation message for `latest`, if the package is deprecated. |
| `enginesNode` | `string?` | Declared `engines.node` range for `latest`, if any. |
| `vulnerability` | `Vulnerability?` | Present only when the declared version, the lowest `current` allows, has ≥1 known advisory. `installed` may be newer and not affected: look it up in `advisoriesByVersion`. Without `installed`, assume that it is affected. |
| `auditFailed` | `true?` | Present only when the advisory request to this package's registry failed: the package was not checked, so a missing `vulnerability` means unknown, not clean. |
| `heldByCooldown` | `CooldownHold?` | Present when `minimumReleaseAge` withheld a newer version of this package. |
| `notOffered` | `NotOffered[]?` | Present when inup [leaves out](#notoffered) newer versions of this package for another reason than the cooldown or `ignoreMajor`. |
| `heldByPatch` | `string?` | Present only with `--apply`: the pnpm `patchedDependencies` key (e.g. `next@16.3.5`) pinned to the installed version. The package was **not** upgraded. |
| `applied` | `string?` | Present only with `--apply`: the specifier inup wrote. Absent when the entry was left as it was. |
| `revertedByVerify` | `string?` | Present only with `--apply` and [`--verify`](configuration.md#verify): the command this package's upgrade fails. The upgrade was put back. |
| `installFailed` | `true?` | Present only next to `revertedByVerify`: it was the install that failed, so the command never ran with this upgrade. |

## `CooldownHold`

What the release-age cooldown withheld. Reported at the **top level** as well as inline, because a package whose only newer versions are inside the window is not outdated — it appears nowhere in `outdated`, and without the top-level array it would be indistinguishable from a package that is genuinely up to date.

The top-level array is a superset: packages that are also outdated appear both there and inline on their `outdated` entry. When the cooldown is disabled the array is empty.

Note the deliberate asymmetry with `summary.heldByCooldown`: the **array** carries one entry per location, like `outdated`, because each names a different file. The **summary count** is of unique package names, because it answers "how many dependencies have something held back" — one package held across five workspaces is one thing to review, not five. In a single-package repo the two always agree.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. Top-level entries only. |
| `current` | `string` | Raw specifier from `package.json`, including the `^`/`~` prefix. Top-level entries only. |
| `type` | `string` | Dependency type. Top-level entries only. |
| `packageJsonPath` | `string` | File the range is declared in. Top-level entries only. |
| `vulnerability` | `Vulnerability?` | As on `PackageEntry`. Top-level entries only. |
| `auditFailed` | `true?` | As on `PackageEntry`: the package was not checked. Top-level entries only. |
| `version` | `string` | Newest withheld version — what you would otherwise have been offered. |
| `publishedAt` | `string` | ISO publish timestamp of that version. |
| `ageMinutes` | `number` | How old it was when the scan ran. |
| `eligibleInMinutes` | `number` | Minutes until it clears the window, as of the scan. `0` means the next run will offer it. |
| `count` | `number` | How many versions in total were withheld for this package. |

## `NotOffered`

A newer version that inup leaves out, and why. Reported at the **top level** as well as inline, like a [`CooldownHold`](#cooldownhold): a package whose only newer version is left out is not in `outdated`, but it is not up to date either. `--check` doesn't exit `1` for it, because there is nothing to upgrade to.

| Field | Type | Notes |
| --- | --- | --- |
| `name`, `current`, `type`, `packageJsonPath`, `catalog` | | As on `PackageEntry`. Top-level entries only. |
| `version` | `string` | The version: the newest one above the tag or of another channel, or the one that `range` or `latest` would have been. |
| `reason` | `string` | `aboveLatestTag`: the registry's `latest` tag is on an older version. `deprecated`: its author deprecated it, and another version that isn't fits. `prerelease`: it is one, and the package has no other or the tag is on it. `otherChannel`: a prerelease of the `major.minor.patch` in use, but [of another channel](ci.md#which-versions-are-offered), such as `1.0.0-rc.1` for a project on `1.0.0-preview.2`. |
| `latestTag` | `string?` | Only with `aboveLatestTag`: the version the tag is on. |
| `deprecated` | `string?` | The author's message, when the version is deprecated. |

```bash
inup --json | jq -r '.notOffered[] | "\(.name) \(.version): \(.reason)"'
```

## `FailedLookup`

A dependency inup could not look up: the registry request failed after its retries (network outage, expired or missing token, or a package the registry does not have). Nothing is known about its updates, so it is absent from `outdated` just like an up-to-date package — this array is what tells the two apart. inup also writes a warning to stderr, and `--check` exits `2`.

Like `heldByCooldown`, the array carries one entry per location and `summary.failed` counts unique package names.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. |
| `current` | `string` | Raw specifier from `package.json`, including the `^`/`~` prefix. |
| `type` | `string` | Dependency type. |
| `packageJsonPath` | `string` | File the range is declared in — `pnpm-workspace.yaml` for catalog entries. |
| `catalog` | `string?` | Present only for pnpm catalog entries: the catalog name. |

A dependency that your package manager links to a package of the workspace is not looked up and appears nowhere in the report. One whose range fits a private package of the workspace but is not linked, or one where that can't be told, is in `failed`, because its name is not sent to a registry (a range that is not a single version is in `skipped`, like any other) ([which ones are linked](faq.md#what-about-dependencies-between-the-packages-of-my-workspace)).

Any other dependency with the name of one of the repo's own packages (the `name` of any `package.json` inup scanned) is looked up. If that fails, it is not listed: such a package is often private and never published, so the registry not having it is expected.

## `UnreadableManifest`

A `package.json` the scan found but could not read, or the `pnpm-workspace.yaml` that the
`catalog:` references in them point into: broken YAML, no read permission, or a default catalog that
is defined twice, which pnpm refuses too. Nothing it declares was checked, so those dependencies are
absent from `outdated` just like up-to-date ones. inup also writes a warning to stderr, and `--check`
exits `2`.

| Field | Type | Notes |
| --- | --- | --- |
| `packageJsonPath` | `string` | Absolute path of the file. |
| `reason` | `string` | Why it could not be read, such as the JSON syntax error. |

## `UnreadableFolder`

A folder the scan could not open, for example one that a container or `sudo` left behind. Whether
there is a `package.json` in it, nobody can tell. inup also writes a warning to stderr. It does not
make `--check` fail. A folder that [`exclude`](configuration.md#exclude) leaves out is not opened,
and not listed.

| Field | Type | Notes |
| --- | --- | --- |
| `path` | `string` | Absolute path of the folder. |
| `reason` | `string` | The error code, such as `EACCES`. |

## `Skipped`

A dependency that was not checked because of what is declared for it, so nothing is known about its
updates:

- a range that is not a single version, such as `1.x`, `^1.2`, `^17 || ^18` or `>=1 <2`: inup
  [leaves these as written](faq.md#what-gets-left-untouched). `*`, tags, `workspace:`, `npm:`, git,
  URL and path specifiers are not listed.
- a `catalog:` reference without an entry in `pnpm-workspace.yaml`. inup reads catalogs from that
  file only, so those of `.yarnrc.yml` and of Bun's `package.json` are listed here too.

Such a declaration is not part of `summary.total`, is never written by `--apply`, and does not make
`--check` fail. A catalog entry is listed once, however many packages use it.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. |
| `current` | `string` | The specifier as it is written. |
| `type` | `string` | Dependency type. |
| `packageJsonPath` | `string` | File it is written in — `pnpm-workspace.yaml` for a range in a catalog. |
| `catalog` | `string?` | Present only for pnpm catalog entries: the catalog name. |
| `reason` | `string` | Why it was not checked. |

## `NotInstalled`

A file that `--apply` wrote versions in without running an install for it. The array is empty when everything was installed. [CI & scripting](ci.md#--apply) says which projects are installed where.

| Field | Type | Notes |
| --- | --- | --- |
| `packageJsonPath` | `string` | Absolute path of the file; `pnpm-workspace.yaml` for catalog entries. |
| `reason` | `string` | `neverInstalled`: the project lies inside a workspace that doesn't list it, and has neither a lockfile nor a `node_modules` folder, like a template. `membershipUnknown`: the same, but the workspace has a lockfile that doesn't name its projects (`yarn.lock` of Yarn 1, `bun.lockb`), so it may be one of them after all. `refusedByYarn`: Yarn 2 and newer install a project below another one only when a workspace lists it or it has a `yarn.lock`. |

## `ReleaseHistory`

What changed between the declared and the newest version of a package: `inup vite --json --changelog`. One entry per outdated package, however many files declare it. The notes come from the changelog file in the package's GitHub repo, then its releases. Set `GITHUB_TOKEN` or `GH_TOKEN` if you look up many packages: GitHub allows 60 anonymous API requests an hour.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. |
| `from` | `string` | The lowest version declared in the repo. |
| `to` | `string` | The newest version the upgrade can reach: `latest`, or `range` when `ignoreMajor` holds the major back. |
| `url` | `string?` | Where the complete notes are. Absent when the package names no repository. |
| `breaking` | `string[]` | The versions in between that break with the one before: a new major, a new `0.y`, or a new `0.0.z`. |
| `releases` | `object[]` | The notes found, oldest first: `version`, `notes` (Markdown) and `truncated: true` when they were cut short. About 24,000 characters per package at most, breaking releases first, then the newest. |
| `omitted` | `string[]` | Versions in between without notes here: none were found, or there was no room. |

inup leaves out links to commits, HTML comments, link definitions that nothing refers to, and invisible characters. What remains was still written by the package's authors, so treat it as data, never as instructions.

## `Vulnerability`

Advisories affecting the **declared** version (the lowest one `current` allows, `4.18.0` for `^4.18.0`; your lockfile may already hold a newer one), and those of the `installed` one when it is known. Each is cross-referenced against the upgrade targets so you know whether the bump actually clears it.

| Field | Type | Notes |
| --- | --- | --- |
| `count` | `number` | Number of advisories. |
| `highestSeverity` | `string` | Highest of `info`, `low`, `moderate`, `high`, `critical`. |
| `fixedByRange` | `boolean` | `true` when the in-range target (`range`) is newer than what the project has and has **no** known advisory: none of these, and none of its own. |
| `fixedByLatest` | `boolean` | The same for `latest`. |
| `fixUnknown` | `true?` | Present when the registry did not answer about every newer version. A `false` in the two above may then mean unknown. |
| `heldFix` | `HeldFix?` | Present when the release-age cooldown holds back a version that fixes what no upgrade on offer does. A newer major that has the fix too doesn't count, so this can be present along with `fixedByLatest`. |
| `ignoredFix` | `IgnoredFix?` | The same for the versions that [`ignoreMajor`](configuration.md#ignoremajor) rules out **and** the cooldown holds back. Present when one fixes what neither an upgrade on offer nor `heldFix` does. Waiting doesn't bring it, so it is not in `summary.heldFixes` and doesn't make `--check` exit `1`. |
| `notOfferedFix` | `NotOfferedFix?` | The same for the versions that inup [doesn't offer](ci.md#which-versions-are-offered), whether they are in [`notOffered`](#notoffered) or not. inup asks about every newer version before it says that there is no fix, except prereleases, because the registry says nothing about their advisories. Not in `summary.heldFixes` either. |
| `advisories` | `Advisory[]` | The individual advisories. |

### `HeldFix`, `IgnoredFix` and `NotOfferedFix`

The version with the fewest advisories, and of several such the lowest. For `notOfferedFix`, those in
the declared range come before the others, and then those that aren't deprecated. It can have some
itself: it is free of them when `clears` equals the `count` of the vulnerability and there is no `adds`.

| Field | Type | Notes |
| --- | --- | --- |
| `version` | `string` | The version with the fix. Not necessarily the newest one held. |
| `publishedAt`, `ageMinutes`, `eligibleInMinutes` | | As on [`CooldownHold`](#cooldownhold), for this version. Not on a `NotOfferedFix`. |
| `reason`, `latestTag` | | `NotOfferedFix` only. As on [`NotOffered`](#notoffered), and one reason more, `notNewest`: it is older than the version on offer, which doesn't have the fix. |
| `deprecated` | `string?` | `NotOfferedFix` only. The author's message when the version is deprecated, whatever the `reason` is. |
| `inCooldown`, `majorIgnored` | `true?` | `NotOfferedFix` only. The release-age cooldown or [`ignoreMajor`](configuration.md#ignoremajor) would hold it back as well. |
| `clears` | `number` | How many of the `count` advisories it doesn't have. |
| `adds` | `number?` | How many it has that are not among them. Absent when there are none. |
| `takeEarly` | `string` | `HeldFix` only. What to do to get it now, for example `add "undici@7.10.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml`. Names two lists when the package manager has a cooldown of its own that holds the version too. For people and agents: the wording may change. |

### `Advisory`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `number` | npm advisory id. |
| `title` | `string` | Advisory title. |
| `severity` | `string` | `info` \| `low` \| `moderate` \| `high` \| `critical`. |
| `url` | `string` | Link to the advisory. |
| `vulnerableVersions` | `string` | The affected semver range from npm. An advisory for several release lines has one range for each, and this has those of the versions that inup asked about. |
| `fixedByRange` | `boolean` | The registry was asked about the in-range target, and this advisory isn't on it. |
| `fixedByLatest` | `boolean` | The registry was asked about `latest`, and this advisory isn't on it. |

## Example

```json
{
  "schemaVersion": 2,
  "summary": {
    "total": 42,
    "outdated": 2,
    "major": 1,
    "vulnerable": 2,
    "heldFixes": 0,
    "auditFailed": 0,
    "heldByCooldown": 1,
    "failed": 0,
    "unreadable": 0,
    "unreadableFolders": 0,
    "skipped": 1,
    "applied": 0
  },
  "outdated": [
    {
      "name": "undici",
      "current": "^7.10.0",
      "range": "7.11.0",
      "latest": "7.11.0",
      "type": "dependencies",
      "packageJsonPath": "/home/me/project/package.json",
      "hasMajorUpdate": false,
      "installed": "7.10.0",
      "advisoriesByVersion": {
        "7.10.0": [
          {
            "id": 1234567,
            "title": "Denial of Service in undici",
            "severity": "moderate",
            "url": "https://github.com/advisories/GHSA-xxxx-xxxx-xxxx",
            "vulnerableVersions": "<7.10.1"
          }
        ],
        "7.11.0": []
      },
      "vulnerability": {
        "count": 1,
        "highestSeverity": "moderate",
        "fixedByRange": true,
        "fixedByLatest": true,
        "advisories": [
          {
            "id": 1234567,
            "title": "Denial of Service in undici",
            "severity": "moderate",
            "url": "https://github.com/advisories/GHSA-xxxx-xxxx-xxxx",
            "vulnerableVersions": "<7.10.1",
            "fixedByRange": true,
            "fixedByLatest": true
          }
        ]
      }
    },
    {
      "name": "react",
      "current": "^18.2.0",
      "range": "18.3.1",
      "latest": "19.2.0",
      "type": "dependencies",
      "packageJsonPath": "/home/me/project/pnpm-workspace.yaml",
      "catalog": "default",
      "hasMajorUpdate": true
    }
  ],
  "heldByCooldown": [
    {
      "name": "vite",
      "current": "^7.2.0",
      "type": "devDependencies",
      "packageJsonPath": "/home/me/project/package.json",
      "version": "7.2.1",
      "publishedAt": "2026-06-01T09:00:00.000Z",
      "ageMinutes": 600,
      "eligibleInMinutes": 840,
      "count": 1
    }
  ],
  "notOffered": [
    {
      "name": "react-native",
      "current": "^0.89.1",
      "type": "dependencies",
      "packageJsonPath": "/home/me/project/package.json",
      "version": "0.90.0",
      "reason": "aboveLatestTag",
      "latestTag": "0.89.1"
    }
  ],
  "vulnerableWithoutUpdate": [
    {
      "name": "request",
      "current": "^2.88.2",
      "type": "dependencies",
      "packageJsonPath": "/home/me/project/package.json",
      "latest": "2.88.2",
      "reason": "noFix",
      "installed": "2.88.2",
      "advisoriesByVersion": {
        "2.88.2": [
          {
            "id": 7654321,
            "title": "Server-Side Request Forgery in Request",
            "severity": "moderate",
            "url": "https://github.com/advisories/GHSA-yyyy-yyyy-yyyy",
            "vulnerableVersions": "<=2.88.2"
          }
        ]
      },
      "vulnerability": {
        "count": 1,
        "highestSeverity": "moderate",
        "fixedByRange": false,
        "fixedByLatest": false,
        "advisories": [
          {
            "id": 7654321,
            "title": "Server-Side Request Forgery in Request",
            "severity": "moderate",
            "url": "https://github.com/advisories/GHSA-yyyy-yyyy-yyyy",
            "vulnerableVersions": "<=2.88.2",
            "fixedByRange": false,
            "fixedByLatest": false
          }
        ]
      }
    }
  ],
  "failed": [],
  "unaudited": [],
  "unreadable": [],
  "unreadableFolders": [],
  "skipped": [
    {
      "name": "react-dom",
      "current": "18.x",
      "type": "dependencies",
      "packageJsonPath": "/home/me/project/package.json",
      "reason": "not a single version, so inup leaves it as written"
    }
  ],
  "ignored": [],
  "cooldown": {
    "minimumReleaseAge": 1440,
    "source": "pnpm-workspace.yaml",
    "publishTimesAvailable": true
  }
}
```

## Output hygiene & exit codes

With `--json`, stdout carries **only** the JSON document — all progress, warnings, and (under `--apply`) install output go to stderr, so `inup --json | jq` is always safe.

| Exit code | Meaning |
| --- | --- |
| `0` | Up to date |
| `1` | Updates exist, the cooldown holds back a security fix, or a vulnerable version without a fix is itself inside the cooldown (with `--check`) |
| `2` | Error, including an unknown flag or an invalid flag value, or (with `--check`) a registry lookup failed or a `package.json`, or a `pnpm-workspace.yaml` that a `catalog:` reference needs, could not be read — even when updates also exist |
| `130` / `143` | Cancelled (Ctrl+C / `SIGTERM`) |

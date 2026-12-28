# JSON report schema

`inup --json` prints one JSON document to stdout and exits — read-only, never writing `package.json` or the lockfile. This page is the field-by-field reference for that document; for when to use it and the surrounding `--check` / `--apply` flags, see [CI & scripting](ci.md).

The payload carries a `schemaVersion` so scripts and agents can pin to a known shape. Only the fields documented here are part of the contract; treat anything else as internal.

## Top level

```ts
{
  schemaVersion: number   // bumped only on a breaking shape change (currently 2)
  summary: {
    total: number         // packages scanned
    outdated: number      // packages with an available update
    major: number         // of the outdated, how many have a `latest` beyond the in-range target
    vulnerable: number | null // of the outdated, the held and `installedInCooldown`, how many have ≥1 known advisory on the installed version; null with --no-audit, or when none of them could be audited (not checked)
    heldFixes: number | null  // UNIQUE packages with a known advisory whose fix the cooldown holds back; null whenever `vulnerable` is
    auditFailed: number   // of the same packages, UNIQUE ones whose registry did not answer the advisory request
    heldByCooldown: number // UNIQUE packages with a withheld version (0 when the cooldown is off)
    failed: number        // UNIQUE packages whose registry lookup failed
  }
  outdated: PackageEntry[]
  heldByCooldown: CooldownHold[]  // every withheld package, outdated or not
  failed: FailedLookup[]          // every dependency inup could not look up
  installedInCooldown?: YoungInstall[] // not outdated, and installed in a version inside the cooldown; present only with `cooldown`
  cooldown?: {                    // present only when a cooldown was configured
    minimumReleaseAge: number     // the window in effect, in minutes
    source: string                // where it was set: "--minimum-release-age", "the inup config file", or the package manager's file (e.g. "pnpm-workspace.yaml")
    publishTimesAvailable: boolean // false = the registry exposed no `time`; the cooldown did nothing
  }
}
```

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
`PackageEntry`, and then `summary.heldFixes`, `heldFix` on `Vulnerability`, and `current`,
`vulnerability` and `auditFailed` on the top-level `heldByCooldown` entries. Since those,
`summary.vulnerable` and `summary.auditFailed` cover the held packages and those in the new top-level
`installedInCooldown` too, not only the outdated.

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

`installedInCooldown` lists the packages with nothing on offer whose installed version came out
within the cooldown. Most are simply new. One with a `vulnerability` and no `heldFix` may be a bad
release: no newer version fixes it, but an older one may be safe. `--check` exits `1` for those.

```bash
inup --json | jq -r '.installedInCooldown[]? | select(.vulnerability)
  | "\(.name) \(.current): \(.version) is \(.ageMinutes) minutes old"'
```

### When the advisory request fails

Advisories are requested from the registry that serves each package. If one registry can't
answer (it is down, or has no advisory endpoint, like many private registries), only its own
packages go unaudited: every outdated or held package it serves carries `auditFailed: true`, and the
other registries' advisories are kept. A package with `auditFailed` and no `vulnerability` was
**not checked** — it is not known to be clean. `summary.vulnerable` counts the packages that were
checked, and is `null` when none of them could be. inup also writes a warning to
stderr naming each registry that failed.

## `PackageEntry`

One entry per outdated package.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | `string` | Package name. |
| `current` | `string` | Raw specifier from `package.json`, including the `^`/`~` prefix. |
| `range` | `string` | The in-range target: the newest version `current`'s operator allows (`^0.2.3` → newest `0.2.x`, `~1.2.3` → newest `1.2.x`; [full rule](ci.md#--apply)). Equal to `current` when nothing newer is in range. |
| `latest` | `string` | Absolute latest published version. |
| `type` | `string` | One of `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`. `--apply` never writes `peerDependencies` entries; they are reported only. |
| `packageJsonPath` | `string` | File the range is declared in — `pnpm-workspace.yaml` for catalog entries. |
| `catalog` | `string?` | Present only for pnpm catalog entries: the catalog name (`default` or a named catalog). |
| `hasMajorUpdate` | `boolean` | `true` when `latest` is newer than `range` — an update the declared range doesn't reach: a new major, a new `0.y` under `^0.y.z`, or a new minor under `~x.y.z`. |
| `deprecated` | `string?` | npm deprecation message for `latest`, if the package is deprecated. |
| `enginesNode` | `string?` | Declared `engines.node` range for `latest`, if any. |
| `vulnerability` | `Vulnerability?` | Present only when the installed version has ≥1 known advisory. |
| `auditFailed` | `true?` | Present only when the advisory request to this package's registry failed: the package was not checked, so a missing `vulnerability` means unknown, not clean. |
| `heldByCooldown` | `CooldownHold?` | Present when `minimumReleaseAge` withheld a newer version of this package. |
| `heldByPatch` | `string?` | Present only with `--apply`: the pnpm `patchedDependencies` key (e.g. `next@16.3.5`) pinned to the installed version. The package was **not** upgraded. |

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
| `vulnerability` | `Vulnerability?` | Present only when the installed version has ≥1 known advisory. Top-level entries only. |
| `auditFailed` | `true?` | As on `PackageEntry`: the package was not checked. Top-level entries only. |
| `version` | `string` | Newest withheld version — what you would otherwise have been offered. |
| `publishedAt` | `string` | ISO publish timestamp of that version. |
| `ageMinutes` | `number` | How old it was when the scan ran. |
| `eligibleInMinutes` | `number` | Minutes until it clears the window, as of the scan. `0` means the next run will offer it. |
| `count` | `number` | How many versions in total were withheld for this package. |

## `YoungInstall`

A package that is not outdated and whose installed version, the lowest one its range allows, came out within the cooldown. The list is present only when a cooldown is configured. A package can be here and in `heldByCooldown`, when a newer version is held back as well.

| Field | Type | Notes |
| --- | --- | --- |
| `name`, `current`, `type`, `packageJsonPath` | `string` | As on a top-level [`CooldownHold`](#cooldownhold). |
| `version` | `string` | The installed version. |
| `publishedAt`, `ageMinutes`, `eligibleInMinutes` | | As on `CooldownHold`, for this version. |
| `vulnerability` | `Vulnerability?` | Present only when this version has ≥1 known advisory. |
| `auditFailed` | `true?` | As on `PackageEntry`: the package was not checked. |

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

A failed lookup for one of the repo's own packages — a name matching the `name` of any `package.json` inup scanned — is not listed: a workspace package referenced by a version range rather than `workspace:` is often private and never published, so the registry not having it is expected. Local packages the registry does have are checked like any other.

## `Vulnerability`

Advisories affecting the **currently-installed** version, each cross-referenced against the upgrade targets so you know whether the bump actually clears it.

| Field | Type | Notes |
| --- | --- | --- |
| `count` | `number` | Number of advisories on the installed version. |
| `highestSeverity` | `string` | Highest of `info`, `low`, `moderate`, `high`, `critical`. |
| `fixedByRange` | `boolean` | `true` when the in-range target (`range`) is newer than the installed version and clears **every** advisory. |
| `fixedByLatest` | `boolean` | The same for `latest`. |
| `heldFix` | `HeldFix?` | Present when the release-age cooldown holds back a version that fixes what no upgrade on offer does. A newer major that has the fix too doesn't count, so this can be present along with `fixedByLatest`. |
| `advisories` | `Advisory[]` | The individual advisories. |

### `HeldFix`

The lowest held version that clears the most advisories.

| Field | Type | Notes |
| --- | --- | --- |
| `version` | `string` | The version with the fix. Not necessarily the newest one held. |
| `publishedAt`, `ageMinutes`, `eligibleInMinutes` | | As on [`CooldownHold`](#cooldownhold), for this version. |
| `clears` | `number` | How many of the advisories it fixes. Less than `count` when it doesn't fix them all. |
| `takeEarly` | `string` | What to do to get it now, for example `add "undici@7.10.1" to minimumReleaseAgeExclude in pnpm-workspace.yaml`. Names two lists when the package manager has a cooldown of its own that holds the version too. For people and agents: the wording may change. |

### `Advisory`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `number` | npm advisory id. |
| `title` | `string` | Advisory title. |
| `severity` | `string` | `info` \| `low` \| `moderate` \| `high` \| `critical`. |
| `url` | `string` | Link to the advisory. |
| `vulnerableVersions` | `string` | The affected semver range, verbatim from npm. |
| `fixedByRange` | `boolean` | The in-range target is no longer in the affected range. |
| `fixedByLatest` | `boolean` | The latest target is no longer in the affected range. |

## Example

```json
{
  "schemaVersion": 2,
  "summary": { "total": 42, "outdated": 3, "major": 1, "vulnerable": 1, "heldFixes": 0, "heldByCooldown": 1, "failed": 0, "auditFailed": 0 },
  "outdated": [
    {
      "name": "undici",
      "current": "^7.10.0",
      "range": "7.11.0",
      "latest": "7.11.0",
      "type": "dependencies",
      "packageJsonPath": "package.json",
      "hasMajorUpdate": false,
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
      "packageJsonPath": "pnpm-workspace.yaml",
      "catalog": "default",
      "hasMajorUpdate": true
    }
  ]
}
```

## Output hygiene & exit codes

With `--json`, stdout carries **only** the JSON document — all progress, warnings, and (under `--apply`) install output go to stderr, so `inup --json | jq` is always safe.

| Exit code | Meaning |
| --- | --- |
| `0` | Up to date |
| `1` | Updates exist, the cooldown holds back a security fix, or a vulnerable version without a fix is itself inside the cooldown (with `--check`) |
| `2` | Error, including an unknown flag or an invalid flag value, or (with `--check`) a registry lookup failed — even when updates also exist |
| `130` / `143` | Cancelled (Ctrl+C / `SIGTERM`) |

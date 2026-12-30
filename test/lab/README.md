# The lab

Runs the built CLI the way a person does: in a real pseudo-terminal, drawn by a terminal emulator
(xterm.js), against a made-up project, registry, GitHub and package manager. Nothing touches the
network, your home directory or your terminal. It needs a Unix system and `python3`, 3.9 or newer.

Unit tests say that a function returns the right lines. The lab says what a user ends up with:

- **The picker:** whether a row got lost, a box is crooked, an update left something behind, a key
  did something else than the key table says, or the picker froze.
- **The upgrade:** whether every file of the repository is, byte for byte, what the guide promises,
  and whether the right package manager ran in the right place.

What it finds becomes a list of issues, with a command that shows each one again.

```bash
pnpm build                # the lab runs dist/cli.js, so build after every change
pnpm lab                  # every scenario, about 40 s; exits 1 when one finds something
pnpm lab keys boxes       # some of them
pnpm lab list             # scenarios, presets and networks
pnpm lab fuzz             # random projects, windows and keys, checked after every key
pnpm lab upgrades         # random repositories, upgraded and compared, a few minutes
pnpm lab speed --against ../other/dist/cli.js   # see "Speed"
pnpm lab hunt             # all but speed, with new seeds, and an issue for every new bug
pnpm lab --help
```

## Work loop

For an agent, or anyone, improving inup. `pnpm lab next` always says what to do now.

1. **Hunt.** `pnpm build && pnpm lab hunt`. It uses seeds nobody has tried, makes each failure as
   small as it can, and adds an issue unless one explains it already. When it is quiet, use the
   picker yourself (below) and look for what is slow, unclear or surprising. The rules can't see
   that. `pnpm lab issues add <title>` writes it down. Put a command behind `again:` only if it exits
   with 1 while the bug is there; otherwise describe the keys and leave it empty.
2. **Look into it.** Every issue is a file. Work out from the README and the guide what should
   happen. The lab is a program too: if inup is right, fix the lab and `reject` the issue. Otherwise
   write the severity, the cause with file and line, the solution, and a theme that related issues
   share. When a person has to decide, `ask`.
3. **Fix a theme**, not a line: everything with one cause is one pull request. `take` its issues, write
   a failing test for the cause, then fix it. `test/helpers/screen.ts` shows what a terminal makes of
   the output.
4. **Check:** `pnpm build && pnpm lab issues check <ids>`, then `pnpm lab`, `pnpm lab upgrades`,
   `pnpm lab fuzz` and `pnpm test:coverage`. For a change to drawing or loading also
   `pnpm lab speed --against` a build from before it.
5. **Show it:** `pnpm lab evidence <ids> --against <cli.js>` runs both builds and writes the before
   and after, with pictures, for the pull request.
6. If the lab could have found it but didn't, add a check, preset or scenario. Then start over.

## Issues

They are Markdown files in `.lab/issues` of the main checkout. All worktrees share them, so several
agents can work at once, and git ignores them.

```bash
pnpm lab issues                      # by theme, the worst first; --all shows what is done too
pnpm lab issues 4                    # one of them
pnpm lab issues check                # runs the command of each; what no longer fails is fixed
pnpm lab issues take 2 4 --by <name>
pnpm lab issues review 2 4 --pr <url>
pnpm lab issues ask 5 <question>     # and answer 5 <answer>, reject 6 <why>
```

An issue is _to look into_, _ready to fix_ (it has a cause and a solution), _taken_, _in review_,
_fixed_ or _rejected_, or it _needs an answer_. A rejected one stays, so that it isn't found again.

## Upgrades

`upgrades.mts` makes a repository from a seed: workspaces, catalogs, nested projects, templates,
symlinks, every kind of range, overrides, `latest` tags, line endings, flags and config. It works out
from the rules in `docs/guide` which files have to change and how, runs inup, and compares all of them,
together with the installs, the exit code, the report and a second run. It uses semver and none of
inup's code. When the guide changes, change `upgradeOf` or `installsOf` and its table in
`test/unit/lab/upgrades.test.ts` too.

`known.mts` lists the bugs it finds that nobody has fixed yet: the rule, why it happens, and a small
repository as an example. A failure that breaks the same rule on the same kind of repository is
counted; everything else makes the run fail. The examples are upgraded every time, so whoever fixes a
bug is told to delete its entry.

`examples.mts` lists repositories that seeds rarely make and that inup gets right, such as a catalog
for each major of react or a `latest` tag on a placeholder. Every run upgrades them as well.

## Speed

```bash
pnpm lab speed --against ../other/dist/cli.js                    # everything, half an hour
pnpm lab speed history folders --runs 3 --against ../other/dist/cli.js
```

It runs the picker, `--json`, `--check` and `--agent`, each with nothing cached and then `again`, and
shows the medians of this build, those of the other one and the difference. It names the file of each
column first, and ends with 2 when both are the same file. Keep the build from
before with `cp -R dist ../before` next to a link to `node_modules`.

Read `work` first: the instructions the processor ran, in millions. Times and processor time say as
much about the computer as about inup, `work` stays within a few percent on a busy one. It needs
macOS (`/usr/bin/time -l`) or Linux with `perf`, where the picker has none. Without them, and on a
virtual Mac, which has no counter, there is `cpu`, the processor time.

Besides `single`, `monorepo` and `huge`, each preset has something that made a real project slow:

| Preset        | What it has                                                     |
| ------------- | --------------------------------------------------------------- |
| `history`     | Packages with up to 1,500 versions, as widely used ones have    |
| `pnpm11`      | pnpm 11 with its cooldown by default, and young versions        |
| `release-age` | The same with the cooldown written down, so publish times count |
| `folders`     | 40,000 folders of build output that git ignores                 |
| `star`        | The same, in a workspace that lists `**`                        |
| `patch`       | The same, with a pinned patch                                   |

`history`, `pnpm11` and `release-age` name no registry, so inup asks `registry.npmjs.org`, which
the lab stands in for. The ones with 40,000 folders take a minute to set up and remove.

### The check on pull requests

The `Speed` job fails a pull request that makes `--json` take more than 10% more processor time than
the last release on npm, or than the tip of `main` that it is merged into. The release alone would
let a pull request use up whatever `main` has gained since, and `main` alone would let many small
slips add up. It runs `huge`, `monorepo` and `release-age` with the native core, first and repeated, the builds
taking turns. A row over the limit is measured again and fails when it still is. The table is in the
summary of the job, with the release against itself as "Noise", and the verdict says which of the
two a row is above. A row that stays more than 5% above the release, and within what passes, turns
nothing red: the job warns about it, on the run and above the table. A build that does not ask about
every package the others ask about, or whose audit fails, is not measured: it would read as faster.

When npm can't be reached to install the release, the job tries a few times and then ends without
failing, with a warning and a line in the summary that the speed was not checked
(`speed-release.mts`).

The Release workflow runs the same job before it releases anything, against the release alone, and
there a run that could not be measured fails ([releasing](../../docs/releasing.md#the-speed-check-before-a-release)).

Processor time says nothing about waiting, so the job also counts, per project (`speed-counts.mts`):

| Count          | More of it means                                                         |
| -------------- | ------------------------------------------------------------------------ |
| `requests`     | Requests to the advisory endpoint                                        |
| `in-a-row`     | Those that wait for the answer to an earlier one: a round trip each      |
| `screen-first` | The picker draws its first screen before it asks about the first package |
| `check-first`  | The picker asks for a newer inup before it asks about the first package  |

The first two are counted for `--json` and the picker, the other two for the picker, each on a first
and a repeated run. An advisory answer is held until everything else has been asked for, so what
comes after it has waited for it. A build that has more of one than the release or `main` is counted
again, and fails when it still has.

A slowdown that is meant to be there goes into `accepted-slowdowns.json`, which is reviewed with the
change that brings it:

```json
[{ "preset": "huge", "upTo": 25, "release": "1.9.3", "reason": "reads the lockfile, to ..." }]
```

`upTo` is in percent, `mode` (`first` or `repeated`) is optional. The entry counts while `release` is
the last one. Against `main`, it counts while `main` has no entry with the same `preset`, `mode`,
`count`, `release` and `upTo`.

For a count, the entry names it and `upTo` is how many there may be, 1 for the two that are yes or no.
`mode` may then also be `picker first` or `picker repeated`:

```json
[{ "preset": "huge", "count": "in-a-row", "upTo": 2, "release": "1.9.3", "reason": "..." }]
```

A change that leaves packages out on purpose is accepted the same way: `"count": "not-asked"`, with
`upTo` for how many packages of that project it may leave out (only the number is kept, so it accepts
any that many), and no `mode`. The advisories count as one.

To run it here:

```bash
node test/lab/speed-check.mts --release <release>/dist/cli.js --head dist/cli.js --base <before>/dist/cli.js
```

`--native` also has every build load its native core, from `native/out`. The job takes the release's
core for both while `native/` is as released, and builds it from source otherwise
(`speed-cores.mts`). `--quiet` is how long, in milliseconds, nothing else may have been asked for
before an advisory request is answered.

## Using it yourself

```bash
pnpm lab open --preset hostile --size 100x30 --network slow
pnpm lab press down space i       # prints the screen, reaction times and anything wrong
pnpm lab type react               # after press /
pnpm lab send m                   # press doesn't return until the network is quiet, send does
pnpm lab press 60x20              # resizes the window
pnpm lab shot tmp/lab/now.png     # a picture with the colors (PNG needs rsvg-convert, .svg nothing)
pnpm lab info                     # timings, every request, changed files, installs
pnpm lab close
```

It stays open between commands, and closes by itself after 15 minutes. `pnpm lab replay --preset
mixed 'down space 80x24 i'` plays keys in one go, but only inside the list: it leaves out keys that
would confirm or quit. `pnpm lab open --early --network slow` shows a picker that is still loading.
`-- <flags>` passes flags to inup, and `--cli <cli.js>` tests another build. When several agents drive
a picker, each adds `--session <name>` to all of its commands.

## Watching

Every picker above runs in a terminal nobody sees. To see them, keep a second window open:

```bash
pnpm lab watch              # shows whatever the lab runs, with the keys; q closes it
pnpm lab watch --pace 400   # also waits 400 ms before every key, so that you can follow
```

It shows one picker at a time, and joins one that is already open. Make the window at least 121x41.
Close it before `pnpm lab speed`: drawing takes processor time.

## What is checked

| Rule                                                                                           | Finds                                                                                                                |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `lost-row`, `unexpected-row`, `duplicate-row`, `order`, `wrong-version`, `wrong-badge`         | The whole list against what the preset must give. The expected rows are worked out with semver, not with inup's code |
| `row-count`, `cursor`, `selection-dots`, `column-alignment`, `gap`                             | A list that contradicts itself                                                                                       |
| `box-crooked`, `box-cut-off`, `lost-header`, `blank-screen`, `junk-text`, `invisible-text`     | A frame that is drawn wrong                                                                                          |
| `stale-text`, `stale-color`                                                                    | An update that left the screen different from a full redraw of the same view                                         |
| `wrong-result`, `wrong-view`                                                                   | A key that did something else than `model.mts`, which follows the README's key table                                 |
| `rows-vanished`, `blank-frame`, `cursor-moved`, `held-back`, `held-count`                      | Trouble while loading, and with the cooldown                                                                         |
| `flicker`                                                                                      | An update of the list that erases the whole screen first                                                             |
| `protocol`, `escape-injection`                                                                 | Output that real terminals show differently, or that registry text got into                                          |
| `exit`, `terminal-left-raw`, `cursor-left-hidden`, `left-on-alternate-screen`, `color-left-on` | A terminal that is not given back as it was                                                                          |
| `wrong-write`, `install`, `silent-failure`, `wrong-confirmation`, `wrong-message`              | What happens around the picker                                                                                       |
| `too-slow`                                                                                     | Time limits, about five times what a laptop needs. In CI they are only printed                                       |
| `too-much-work`, `not-cached`                                                                  | More screen updates, bytes or downloads than the same thing needs today                                              |
| `another-report`                                                                               | Two runs of one project that say different things: another disk, registry or language                                |
| `died`, `stuck`                                                                                | A crash, or something that never came. Everything has a limit: 2 minutes for a scenario                              |
| `left-the-machine`                                                                             | A connection to anywhere but the lab. It is refused                                                                  |

For upgrades:

| Rule                                                  | Finds                                                                 |
| ----------------------------------------------------- | --------------------------------------------------------------------- |
| `wrong-version`, `not-upgraded`, `should-have-stayed` | A range that is not what the guide's tables say                       |
| `other-file`, `wrong-layout`                          | Anything else that changed: another file, line endings, a comment     |
| `install`                                             | The wrong package manager, in the wrong directory, too often or never |
| `wrong-registry`                                      | A package name that was sent to a registry the project does not use   |
| `silent-skip`                                         | "Up to date" about something that was not checked                     |
| `second-run`                                          | A command that is not done after one run                              |
| `exit`, `report`                                      | An exit code or `--json` that says something else than what happened  |
| `wrong-confirmation`, `wrong-message`                 | The question before, or the number after, is not what was upgraded    |

## What it does not notice

- That every update got a little slower, or that a run is more work than it was: `pnpm lab speed
  --against` a build from before shows it. No scenario compares two builds; on pull requests the
  `Speed` job does, for `--json`, and by its counts for the picker.
- What the boxes say. They have to be drawn right, scroll and close; nobody compares their text.
- A color that is wrong but readable.
- What a real package manager makes of the result, and anything on Windows. The package managers are
  stand-ins that write down how they were called.
- The native core. It connects without Node, so the lab keeps it off, but for the speed check.
- With random keys, the confirmation and anything after it: they never confirm. The `confirmation`
  and `pick-and-install` scenarios and `pnpm lab upgrades` do. And only the `hostile` preset has
  emoji in its boxes.

## How it fits together

`app.mts` sets up the project, the registry and a home directory in a temporary folder and starts
inup in it. `terminal.mts` runs it through `pty-host.py` and draws the output. `probe.cjs` is loaded
into inup: it sends requests for public hosts to the lab, refuses other connections, records freezes,
and reports when inup has nothing left to do, so no check depends on a pause being long enough.
`presets.mts` and `registry.mts` make the world, `picker.mts` reads the screen, `checks.mts` and
`model.mts` judge it, and `scenarios.mts` and `fuzz.mts` press the keys. `upgrades.mts` does the same for whole repositories.
`speed-check.mts` is the check on pull requests.
`hunt.mts` brings what they find to `issues.mts`, and `evidence.mts` puts the pictures for a pull
request on a branch of their own. `test/unit/lab` shows each check a broken screen, to
prove that it would notice.

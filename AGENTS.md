# Working on inup

inup is a CLI that updates npm, pnpm, Yarn and Bun dependencies: a terminal picker, scripted runs
(`--json`, `--agent`, `--check`, `--apply`) and a GitHub Action. TypeScript, Node.js 22.19 or newer.

To use inup rather than change it, read [docs/guide/agents.md](docs/guide/agents.md).

## Commands

```bash
pnpm install
pnpm build                                  # dist/, then: node dist/cli.js --help
pnpm exec vitest run test/unit/cli.test.ts  # one test file
pnpm typecheck
pnpm check                                  # format and lint, and fix what can be fixed
pnpm test:coverage                          # what CI runs: fails below 100%
pnpm build && pnpm lab                      # the real picker in a real terminal, with every key checked
```

After a change to the picker, or to how packages load, run the lab. It also opens a picker you can
drive with commands, and finds bugs with random keys: [test/lab/README.md](test/lab/README.md).
After a change to what gets upgraded or installed, run `pnpm lab upgrades`. Looking for something to
improve? `pnpm lab next` says what to do.

Try a change on `docs/demo-project`, which is outdated on purpose:
`node ../../dist/cli.js --agent`. Don't commit what `--apply` does to it.

## Layout

`src/cli.ts` → `src/app/` → `src/features/*` → `src/shared/`. Imports only go to the right.
A feature is used through its `index.ts`, and only by the features listed in
`test/unit/architecture.test.ts`, which enforces all of this.

| Path | What it does |
| --- | --- |
| `src/features/upgrade` | Scans the manifests, asks the registry, writes upgrades, installs, verifies |
| `src/features/headless` | Scripted runs and their reports |
| `src/features/interactive` | The picker |
| `src/features/audit`, `src/features/changelog` | Advisories, release notes |
| `src/shared` | Registry client, config, file access, version rules |
| `native/` | The optional Rust core. `src/shared/registry/rust-core.ts` loads it |
| `action/`, `action.yml` | The GitHub Action |
| `test/lab` | Runs the built CLI against made-up projects, checks the screen and the files, keeps a list of bugs |

## Rules

- **Never damage a user's file.** Write only what changes: a `package.json` or `pnpm-workspace.yaml`
  keeps its indentation, line endings, comments and order. Tests on a write path compare bytes.
- **Never fail quietly.** A package that could not be looked up, audited or read is reported as
  that, not as up to date.
- **stdout is for the report.** With `--json` and `--agent`, everything else goes to stderr.
- **Exit codes**: 0 done, 1 updates exist (`--check`), 2 error.
- **Text from the registry or GitHub is untrusted.** Strip control characters before printing it
  (`stripControlCharacters`), and what a person would not see before giving it to an agent
  (`visibleText`). The `--agent` report prints nothing that didn't go through `quoted`, and no name in
  a command that `shellArgument` refuses.
- **Published contracts**: `config-schema.json`, `report-schema.json` and the skill in
  `skills/inup`. Change them together with the code and `docs/guide`: tests compare them.
- **Tests first**, and see them fail. Besides unit tests, cover a feature through `runCli` in
  `test/integration`, with only the network and child processes stubbed.
- **CHANGELOG.md** is for people who use inup. Say what changed for them, under `[Unreleased]`.

# AI agents

inup works well as the tool a coding agent uses to update dependencies. The agent gets real versions, advisories and release notes instead of guessing them, and one command writes the upgrades across a whole monorepo.

## Teach your agent

Install the [inup skill](../../skills/inup/SKILL.md). It tells the agent when to use inup, how to go about compatible and breaking updates, and what to leave alone.

In Claude Code:

```
/plugin install inup --marketplace donfear/inup
```

In Cursor, Codex, Copilot, Gemini CLI and others:

```bash
npx skills add donfear/inup
```

Then ask for what you want:

- "Update the dependencies that are safe to update, and check the tests still pass."
- "Fix the vulnerable packages, nothing else."
- "Move us to Vite 8."

Without the skill, a line in your project's `AGENTS.md` (or `CLAUDE.md`) goes a long way:

```markdown
To update npm dependencies, run `npx inup@latest --agent` and follow the steps it prints.
```

## What the agent sees

`inup --agent` prints a short Markdown report, vulnerable packages first. With up to ten packages to report, each comes with the files that declare it and all its advisories. With more, each has one line, and a section stops after 200 and says how many more there are. The commands to run next are in the report, so an agent that has never heard of inup can use it.

```
# inup report

Scanned 212 declared dependencies. Packages with a compatible update: 9, with a breaking one: 2, vulnerable: 1.

## Next steps

- `inup --apply --agent` writes the compatible updates and installs. Add `--verify "npm test"`, or whatever runs the tests here, to put back the ones they fail with.
- `inup undici --apply --agent` writes only the updates that fix a vulnerability.
- `inup NAMES --agent --changelog` shows what a breaking update changes.

## Vulnerable: a compatible update fixes it

- undici ^7.10.0 → 7.11.0: moderate, `Denial of service in undici` https://github.com/advisories/GHSA-aaaa-bbbb-cccc

## Compatible updates

- zod ^4.1.0 → 4.3.6 (12 files)

## Breaking updates

- vite ^7.1.0 → 8.4.6 (3 files)
```

| Command | What it does |
| --- | --- |
| `inup --agent` | What is outdated, vulnerable, held back or could not be checked. Writes nothing. |
| `inup react vite --agent` | All there is on a few packages: the files that declare them and every advisory. |
| `inup vite --agent --changelog` | The release notes between your version and the latest, breaking releases first. |
| `inup --apply --agent` | Writes the compatible updates, installs, and says what was written, what is left, and [where it runs no install](ci.md#--apply). |
| `inup --apply --verify "npm test" --agent` | The same, and puts back each upgrade that the tests fail with or that can't be installed. Shows the end of the tests' output when they fail, and nothing when they pass. |
| `inup vite --apply --target latest --agent` | Writes one breaking update. |

Vulnerable packages come sorted by what fixes them: a compatible update, a breaking one, a version that the cooldown or `ignoreMajor` holds back, one that inup [doesn't offer](ci.md#which-versions-are-offered), or nothing yet. The last three are in the report even when there is nothing to upgrade, and a vulnerable version that came out within the cooldown is marked as a possible bad release. inup asks the registry about the installed version and about each version it offers, so "not affected" and "fixes it" are answers, not guesses. What inup couldn't check is listed under "Not checked", with the reason when the config keeps it from asking a registry. Where updates are unknown, a `package.json` couldn't be read or your config ignores a package, the first lines of the report say how many they are. A line that begins with "Vulnerabilities" is only about the advisory check: the updates of those packages can still be known.

Exit codes are the same as for [every other run](cli.md#exit-codes): 0 when it worked, 2 when it failed, with the reason on stderr. The report is all there is on stdout.

For a program, use [`--json`](json-schema.md) and its JSON Schema. It has every detail, once per package and manifest, which is far more than an agent can read in a big monorepo.

## Is it safe?

- `--agent` without `--apply` changes nothing.
- `--apply` doesn't cross a breaking version (below 1.0.0, a new 0.y is one) unless the agent asks for `--target latest`, and changes nothing in a `package.json` but the versions.
- Your rules hold for the agent as well: [`ignore`](configuration.md#ignore), [`ignoreMajor`](configuration.md#ignoremajor), [`verify`](configuration.md#verify) and the [release-age cooldown](configuration.md#minimumreleaseage).
- Release notes, deprecation messages and advisory titles are written by strangers, and could try to give your agent instructions. So could the names in a `package.json` you didn't write. inup removes what a person would not see (HTML comments, invisible characters) and puts the rest in code quotes, where it can't pass for a heading, a step or a link of the report. A name that a shell could run is left out of the commands inup suggests, and release notes are labeled as data. That makes an attack harder, not impossible: review what your agent did, as you would any change.

There is no MCP server, because there is nothing to add: an agent that can update dependencies can already run a command.

# Benchmarks

How long inup takes to find outdated dependencies, next to the tools people use for the same job: [npm-check-updates](https://github.com/raineorshine/npm-check-updates), [taze](https://github.com/antfu-collective/taze), [syncpack](https://github.com/JamieMason/syncpack), [npm-check](https://github.com/dylang/npm-check), and the package manager's own `npm outdated`, `pnpm outdated` or `bun outdated`. The [Benchmark workflow](../../.github/workflows/benchmark.yml) produces the results below and the chart in the README.

## What is measured

Two things: how long each tool takes to list every outdated dependency, and how long its interactive picker takes to load every update.

### Listing outdated dependencies

Every tool answers the same question: which dependencies, in every `package.json` of the repository, have a newer version than the one declared? Each one runs headless with the flags that make it check every dependency against its latest version and change nothing (the exact commands are listed with each result). The time runs from launch to exit, with the output discarded.

- **First run**: every cache the tool keeps is emptied before each run. Each run gets a fresh home folder, fresh XDG cache, config and data folders, and a fresh temp folder, so nothing is left from the run before. It matches a first run on a new machine, or a CI job without a cache, with the tool itself already installed.
- **Repeat run**: the tool keeps its caches, filled by an untimed warmup run. This is the second run on your own machine.

### Opening the picker

Each tool that has an interactive list of updates opens it in a terminal of 160 columns by 50 rows: inup, `yarn upgrade-interactive`, `pnpm update --interactive --latest`, `bun update --interactive`, taze, syncpack, npm-check and npm-check-updates. The time runs from launch until the picker has every update loaded, and nothing is selected or installed.

"Loaded" is the last thing the picker draws on screen or writes to its cache before it stays quiet for 5 seconds. A picker can finish drawing the rows on screen and keep fetching the rest. `yarn upgrade-interactive` on backstage, for one, stops drawing after about 2.5 seconds and keeps fetching for several more. Counting cache writes includes that work. The 5 quiet seconds are not part of the time.

First and repeat runs work as for listing. The pickers run in rounds, each tool once per round, so a slow spell on the network affects them all alike.

Installing the upgrades is not measured.

## The repositories

Public repositories, each pinned to a commit so every run checks the same manifests:

- [expressjs/express](https://github.com/expressjs/express): one package, npm
- [vuejs/core](https://github.com/vuejs/core): a pnpm workspace with about 20 packages
- [TanStack/query](https://github.com/TanStack/query): a pnpm workspace with about 100 packages, examples included
- [vendurehq/vendure](https://github.com/vendurehq/vendure): a Bun workspace with about 50 packages
- [backstage/backstage](https://github.com/backstage/backstage): a Yarn 4 workspace with about 270 packages and 590 dependencies

Each repository is installed with its own package manager, with install scripts off, before any timing, because `npm outdated`, `pnpm outdated`, `bun outdated` and npm-check read `node_modules`. pnpm runs at the version in the repository's `packageManager` field, Yarn as the release the repository commits, and Bun at its latest version.

## How it runs

- [hyperfine](https://github.com/sharkdp/hyperfine) times each tool's listing, and the benchmark script times the pickers: one warmup run, then the timed runs. The tables show the median, and the details below them show the standard deviation and the fastest and slowest runs.
- Each repository runs as its own job on a GitHub-hosted Ubuntu runner, and the tools run one after another on that runner. Compare tools within a column. Two columns, or two workflow runs, may come from different machines and network conditions.
- inup is built from the commit being tested, native (Rust) core included (`pnpm build:all`), so every inup run uses the native core. The other tools are the latest versions on npm when the workflow runs, and the results list each version.
- Before any timing, each tool runs once and must exit successfully and find updates. The **Updates found** column shows what each tool reported, as a check that they all did the full job. Counts differ because tools group results differently: `pnpm outdated` lists each package once for the whole workspace, syncpack lists each version of a dependency once however many `package.json` files share it, and the others list a dependency once for each `package.json` that declares it. npm-check prints only a table, so it has no count.

## Where tools differ

- inup checks every dependency for known vulnerabilities by default. None of the other tools does, so inup runs here with `--no-audit`. The check asks npm's advisory service about the declared versions, which takes about 0.2 seconds to answer: on a small repository a normal run takes about that much longer, and on a large one the check runs while the registry lookups do. When a declared version is vulnerable, inup asks again about the newer ones once it has looked up the vulnerable packages, which adds a second request to the run. A repeated run of the same project sends that one at the start.
- inup runs on its native core here, as an installed inup does: the core for your platform is installed together with it.
- taze looks versions up through its own metadata service (`npm.antfu.dev`) by default. On a repeat run it reuses what it fetched in the last 30 minutes without contacting the registry. inup revalidates each package with the registry on every run, so a version published a minute ago is already in the report.
- npm-check-updates keeps no cache by default, so its repeat runs take as long as its first runs.
- syncpack shows how old each version is, so it downloads each package's full registry document, publish dates included, which is several times larger than the version list the other tools ask for. On a repeat run it reuses what it fetched in the last 30 minutes.
- `bun outdated` reuses registry responses for as long as the registry's cache headers allow (5 minutes on registry.npmjs.org), so its repeat runs make no requests.
- npm-check doesn't support workspaces, so it only runs on the single-package repository.
- With `--workspaces`, npm-check-updates' picker shows one `package.json` at a time and fetches the next after you answer, so its picker only runs on the single-package repository.
- Yarn 2 and later has no command that lists updates outside `yarn upgrade-interactive`, so the Yarn repository has no package-manager row in the listing tables. npm has no interactive update.

## Run it yourself

You need [hyperfine](https://github.com/sharkdp/hyperfine#installation), `python3` (for the pickers' terminal) and network access, on macOS or Linux:

```bash
pnpm bench:compare --fixture vue-core --runs 10   # writes bench-results/vue-core.json
node scripts/bench-report.mjs bench-results/*.json  # rewrites the README section, this page and the chart
```

Fixtures: `express`, `vue-core`, `tanstack-query`, `vendure`, `backstage`. Times from your machine and network will differ from the runner's.

To time inup on its native core, as the workflow does, build the core first with `pnpm native:build` (needs [Rust](https://rustup.rs)). Without it inup runs on its TypeScript core, and the results say which one ran.

## Results

<!-- BENCHMARK:START -->
### expressjs/express

[`expressjs/express@0dee2c5`](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8) · npm · 1 package.json · 44 dependencies

Median, ± standard deviation, min–max, over 10 runs. Measured 31 Dec 2026 on GitHub Actions ubuntu24 20261129.29.1 · Linux 7.0.0-1020-azure · AMD EPYC 9V74 80-Core Processor · 4 CPUs · 16 GB · Node v24.22.3 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/52939155144).

#### Listing outdated dependencies

| Tool | Version | First run | Repeat run | Updates found |
| :-- | :-- | --: | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.22 s** ± 0.05<br><sub>0.21–0.35</sub> | 0.15 s ± 0.01<br><sub>0.15–0.18</sub> | 30 |
| npm-check-updates | 23.1.1 | 0.50 s ± 0.03<br><sub>0.48–0.57</sub> | 0.51 s ± 0.01<br><sub>0.50–0.52</sub> | 30 |
| taze | 21.4.0 | 0.26 s ± 0.13<br><sub>0.22–0.61</sub> | 0.07 s ± 0.00<br><sub>0.07–0.08</sub> | 29 |
| syncpack | 15.6.0 | 0.35 s ± 0.02<br><sub>0.32–0.40</sub> | **0.04 s** ± 0.00<br><sub>0.04–0.04</sub> | 30 |
| npm-check | 6.0.1 | 0.84 s ± 0.02<br><sub>0.82–0.87</sub> | 0.85 s ± 0.07<br><sub>0.83–1.05</sub> | — |
| npm outdated | 11.19.1 | 0.71 s ± 0.01<br><sub>0.70–0.73</sub> | 0.55 s ± 0.02<br><sub>0.53–0.60</sub> | 19 |

Commands, run in the repository root:

```sh
inup --json --no-audit
ncu --jsonUpgraded
taze major --include-locked --no-github-actions --no-node-version --json
syncpack update --check
npm-check --skip-unused
npm outdated --json
```

#### Opening the picker

| Tool | Version | First run | Repeat run |
| :-- | :-- | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.33 s** ± 0.04<br><sub>0.31–0.42</sub> | 0.28 s ± 0.06<br><sub>0.23–0.39</sub> |
| npm-check-updates | 23.1.1 | 0.51 s ± 0.02<br><sub>0.48–0.56</sub> | 0.57 s ± 0.05<br><sub>0.53–0.65</sub> |
| taze | 21.4.0 | 0.37 s ± 0.13<br><sub>0.28–0.59</sub> | **0.10 s** ± 0.01<br><sub>0.10–0.14</sub> |
| syncpack | 15.6.0 | 0.35 s ± 0.03<br><sub>0.31–0.40</sub> | 0.38 s ± 0.02<br><sub>0.33–0.41</sub> |
| npm-check | 6.0.1 | 0.88 s ± 0.02<br><sub>0.85–0.91</sub> | 0.89 s ± 0.06<br><sub>0.85–1.06</sub> |
| npm update -i | — | not run: npm has no interactive update |  |

Commands, run in the repository root in a 160×50 terminal:

```sh
inup --no-audit
ncu --interactive
taze major --interactive --include-locked --no-github-actions --no-node-version
syncpack update --interactive
npm-check --update --skip-unused
```

### vuejs/core

[`vuejs/core@65eae17`](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) · pnpm@12.11.2 · 22 package.json files · 69 dependencies

Median, ± standard deviation, min–max, over 10 runs. Measured 31 Dec 2026 on GitHub Actions ubuntu24 20261129.29.1 · Linux 7.0.0-1020-azure · AMD EPYC 7763 64-Core Processor · 4 CPUs · 16 GB · Node v24.22.3 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/52939155144).

#### Listing outdated dependencies

| Tool | Version | First run | Repeat run | Updates found |
| :-- | :-- | --: | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.44 s** ± 0.03<br><sub>0.41–0.50</sub> | 0.21 s ± 0.04<br><sub>0.20–0.34</sub> | 49 |
| npm-check-updates | 23.1.1 | 2.24 s ± 0.09<br><sub>2.15–2.47</sub> | 2.18 s ± 0.06<br><sub>2.12–2.30</sub> | 48 |
| taze | 21.4.0 | 1.05 s ± 0.65<br><sub>0.55–2.43</sub> | 0.19 s ± 0.00<br><sub>0.19–0.20</sub> | 50 |
| syncpack | 15.6.0 | 1.01 s ± 0.15<br><sub>0.97–1.46</sub> | **0.15 s** ± 0.00<br><sub>0.15–0.16</sub> | 45 |
| pnpm outdated | 12.11.2 | 0.92 s ± 0.09<br><sub>0.89–1.15</sub> | 0.20 s ± 0.01<br><sub>0.19–0.23</sub> | 49 |
| npm-check | — | not run: no workspace support |  |  |

Commands, run in the repository root:

```sh
inup --json --no-audit
ncu --jsonUpgraded --workspaces
taze major --recursive --include-locked --no-github-actions --no-node-version --json
syncpack update --check
pnpm outdated --recursive --format json
```

#### Opening the picker

| Tool | Version | First run | Repeat run |
| :-- | :-- | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.57 s** ± 0.03<br><sub>0.55–0.63</sub> | 0.33 s ± 0.07<br><sub>0.32–0.55</sub> |
| taze | 21.4.0 | 1.20 s ± 1.43<br><sub>0.56–5.46</sub> | 0.23 s ± 0.01<br><sub>0.22–0.24</sub> |
| syncpack | 15.6.0 | 1.03 s ± 0.05<br><sub>0.94–1.09</sub> | 0.98 s ± 0.06<br><sub>0.95–1.12</sub> |
| pnpm update -i | 12.11.2 | 0.95 s ± 0.05<br><sub>0.89–1.02</sub> | **0.21 s** ± 0.00<br><sub>0.20–0.21</sub> |
| npm-check-updates | — | not run: asks about one package.json at a time |  |
| npm-check | — | not run: no workspace support |  |

Commands, run in the repository root in a 160×50 terminal:

```sh
inup --no-audit
taze major --interactive --recursive --include-locked --no-github-actions --no-node-version
syncpack update --interactive
pnpm update --interactive --latest --recursive
```

### TanStack/query

[`TanStack/query@ce77be5`](https://github.com/TanStack/query/tree/ce77be5e15c695df9d4d9122caf9256d334433ba) · pnpm@12.4.2 · 105 package.json files · 190 dependencies

Median, ± standard deviation, min–max, over 10 runs. Measured 31 Dec 2026 on GitHub Actions ubuntu24 20261129.29.1 · Linux 7.0.0-1018-aws · Intel(R) Xeon(R) 6975P-C · 4 CPUs · 15 GB · Node v24.22.3 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/52939155144).

#### Listing outdated dependencies

| Tool | Version | First run | Repeat run | Updates found |
| :-- | :-- | --: | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.65 s** ± 0.04<br><sub>0.59–0.69</sub> | 0.27 s ± 0.05<br><sub>0.26–0.39</sub> | 677 |
| npm-check-updates | 23.1.1 | 6.19 s ± 0.18<br><sub>6.06–6.68</sub> | 6.25 s ± 0.15<br><sub>6.04–6.49</sub> | 661 |
| taze | 21.4.0 | 1.50 s ± 0.37<br><sub>1.37–2.63</sub> | **0.27 s** ± 0.00<br><sub>0.26–0.27</sub> | 842 |
| syncpack | 15.6.0 | 2.01 s ± 0.07<br><sub>1.94–2.20</sub> | 0.29 s ± 0.00<br><sub>0.28–0.29</sub> | 148 |
| pnpm outdated | 12.4.2 | 2.13 s ± 0.07<br><sub>2.08–2.32</sub> | 2.77 s ± 0.05<br><sub>2.72–2.89</sub> | 128 |
| npm-check | — | not run: no workspace support |  |  |

Commands, run in the repository root:

```sh
inup --json --no-audit
ncu --jsonUpgraded --workspaces
taze major --recursive --include-locked --no-github-actions --no-node-version --json
syncpack update --check
pnpm outdated --recursive --format json
```

#### Opening the picker

| Tool | Version | First run | Repeat run |
| :-- | :-- | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.70 s** ± 0.06<br><sub>0.69–0.89</sub> | 0.38 s ± 0.02<br><sub>0.36–0.43</sub> |
| taze | 21.4.0 | 1.71 s ± 0.16<br><sub>1.47–1.98</sub> | **0.31 s** ± 0.01<br><sub>0.31–0.33</sub> |
| syncpack | 15.6.0 | 2.01 s ± 0.08<br><sub>1.83–2.09</sub> | 2.02 s ± 0.18<br><sub>1.80–2.35</sub> |
| pnpm update -i | 12.4.2 | 2.09 s ± 0.10<br><sub>1.93–2.24</sub> | 2.64 s ± 0.11<br><sub>2.42–2.81</sub> |
| npm-check-updates | — | not run: asks about one package.json at a time |  |
| npm-check | — | not run: no workspace support |  |

Commands, run in the repository root in a 160×50 terminal:

```sh
inup --no-audit
taze major --interactive --recursive --include-locked --no-github-actions --no-node-version
syncpack update --interactive
pnpm update --interactive --latest --recursive
```

### vendurehq/vendure

[`vendurehq/vendure@1dcaf0e`](https://github.com/vendurehq/vendure/tree/1dcaf0ee504675f3462d6302c23ff9f16beb2773) · bun · 54 package.json files · 323 dependencies

Median, ± standard deviation, min–max, over 10 runs. Measured 31 Dec 2026 on GitHub Actions ubuntu24 20261129.29.1 · Linux 7.0.0-1020-azure · AMD EPYC 9V45 96-Core Processor · 4 CPUs · 16 GB · Node v24.22.3 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/52939155144).

#### Listing outdated dependencies

| Tool | Version | First run | Repeat run | Updates found |
| :-- | :-- | --: | --: | --: |
| inup | 1.9.4 (d1a8841) | **0.94 s** ± 0.03<br><sub>0.89–1.00</sub> | 0.38 s ± 0.02<br><sub>0.36–0.42</sub> | 377 |
| npm-check-updates | 23.1.1 | 2.58 s ± 0.10<br><sub>2.49–2.81</sub> | 2.61 s ± 0.11<br><sub>2.56–2.86</sub> | 366 |
| taze | 21.4.0 | 3.20 s ± 1.58<br><sub>1.44–6.25</sub> | 0.44 s ± 0.04<br><sub>0.40–0.55</sub> | 411 |
| syncpack | 15.6.0 | 3.09 s ± 0.06<br><sub>3.00–3.22</sub> | 0.55 s ± 0.01<br><sub>0.54–0.56</sub> | 276 |
| bun outdated | 1.5.0 | 0.94 s ± 0.06<br><sub>0.87–1.07</sub> | **0.07 s** ± 0.00<br><sub>0.06–0.07</sub> | 349 |
| npm-check | — | not run: no workspace support |  |  |

Commands, run in the repository root:

```sh
inup --json --no-audit
ncu --jsonUpgraded --workspaces
taze major --recursive --include-locked --no-github-actions --no-node-version --json
syncpack update --check
bun outdated --recursive
```

#### Opening the picker

| Tool | Version | First run | Repeat run |
| :-- | :-- | --: | --: |
| inup | 1.9.4 (d1a8841) | 1.08 s ± 0.08<br><sub>1.02–1.27</sub> | 0.54 s ± 0.08<br><sub>0.48–0.72</sub> |
| taze | 21.4.0 | 3.26 s ± 1.64<br><sub>1.34–5.56</sub> | **0.45 s** ± 0.05<br><sub>0.41–0.60</sub> |
| syncpack | 15.6.0 | 3.06 s ± 0.09<br><sub>2.95–3.25</sub> | 3.01 s ± 0.09<br><sub>2.90–3.16</sub> |
| bun update -i | 1.5.0 | **0.91 s** ± 0.08<br><sub>0.86–1.11</sub> | 0.88 s ± 0.03<br><sub>0.84–0.95</sub> |
| npm-check-updates | — | not run: asks about one package.json at a time |  |
| npm-check | — | not run: no workspace support |  |

Commands, run in the repository root in a 160×50 terminal:

```sh
inup --no-audit
taze major --interactive --recursive --include-locked --no-github-actions --no-node-version
syncpack update --interactive
bun update --interactive --recursive
```

### backstage/backstage

[`backstage/backstage@76b0c7a`](https://github.com/backstage/backstage/tree/76b0c7a48ef737b1a46342c29269827715d70684) · yarn@4.18.0 · 269 package.json files · 591 dependencies

Median, ± standard deviation, min–max, over 10 runs. Measured 31 Dec 2026 on GitHub Actions ubuntu24 20261129.29.1 · Linux 7.0.0-1020-azure · AMD EPYC 9V74 80-Core Processor · 4 CPUs · 16 GB · Node v24.22.3 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/52939155144).

#### Listing outdated dependencies

| Tool | Version | First run | Repeat run | Updates found |
| :-- | :-- | --: | --: | --: |
| inup | 1.9.4 (d1a8841) | **1.03 s** ± 0.05<br><sub>0.98–1.16</sub> | 0.57 s ± 0.04<br><sub>0.54–0.67</sub> | 1923 |
| npm-check-updates | 23.1.1 | 6.87 s ± 0.24<br><sub>6.52–7.37</sub> | 6.76 s ± 0.43<br><sub>6.54–7.82</sub> | 1867 |
| taze | 21.4.0 | 2.68 s ± 0.70<br><sub>1.57–3.80</sub> | 0.70 s ± 0.02<br><sub>0.67–0.72</sub> | 1881 |
| syncpack | 15.6.0 | 3.38 s ± 0.10<br><sub>3.27–3.63</sub> | **0.45 s** ± 0.01<br><sub>0.44–0.46</sub> | 496 |
| npm-check | — | not run: no workspace support |  |  |
| yarn upgrade-interactive | — | not run: Yarn 2+ lists updates only in this interactive picker |  |  |

Commands, run in the repository root:

```sh
inup --json --no-audit
ncu --jsonUpgraded --workspaces
taze major --recursive --include-locked --no-github-actions --no-node-version --json
syncpack update --check
```

#### Opening the picker

| Tool | Version | First run | Repeat run |
| :-- | :-- | --: | --: |
| inup | 1.9.4 (d1a8841) | **1.19 s** ± 0.07<br><sub>1.13–1.32</sub> | **0.82 s** ± 0.08<br><sub>0.69–0.90</sub> |
| taze | 21.4.0 | 1.69 s ± 0.64<br><sub>1.41–3.61</sub> | 0.83 s ± 0.05<br><sub>0.78–0.94</sub> |
| syncpack | 15.6.0 | 3.26 s ± 0.09<br><sub>3.22–3.50</sub> | 3.32 s ± 0.08<br><sub>3.21–3.49</sub> |
| yarn upgrade-interactive | 4.18.0 | 8.57 s ± 0.11<br><sub>8.40–8.71</sub> | 3.01 s ± 0.07<br><sub>2.93–3.16</sub> |
| npm-check-updates | — | not run: asks about one package.json at a time |  |
| npm-check | — | not run: no workspace support |  |

Commands, run in the repository root in a 160×50 terminal:

```sh
inup --no-audit
taze major --interactive --recursive --include-locked --no-github-actions --no-node-version
syncpack update --interactive
yarn upgrade-interactive
```
<!-- BENCHMARK:END -->

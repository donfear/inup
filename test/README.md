# Testing Strategy

> **Before pushing:** run `pnpm test:coverage`, not just `pnpm test`. CI's canonical
> cell runs the coverage command with 100% thresholds, and a test can pass plain but
> fail under instrumentation. Then `pnpm vitest run badges-readme` (README badges
> must match the coverage output; refresh with `pnpm docs:badges`).

This directory contains the test suite for `inup`: unit tests, integration tests, and the shared harnesses that make the interactive TUI testable without a real terminal.

## Test Structure

```
test/
├── unit/                    # Unit tests (mirrors src/)
│   ├── app/                 # composition root (upgrade-runner, interactive-ui)
│   ├── features/
│   │   ├── audit/           # vulnerability checker, presenter, controller
│   │   ├── changelog/       # clients, parsers, services
│   │   ├── debug/           # perf logger + performance tracker
│   │   ├── headless/        # --json/--check/--apply runner + report
│   │   ├── interactive/     # the TUI: session, dispatch, state, renderers, modals
│   │   └── upgrade/         # package detector + upgrader
│   ├── shared/              # exec, fs, versions, config, terminal,
│   │   └── ...              #   http, registry, package-manager
│   ├── action/              # GitHub Action helpers
│   └── cli.test.ts
├── integration/             # Integration tests
│   ├── package-managers.test.ts
│   ├── services.test.ts
│   ├── apply-config-invariant.test.ts
│   ├── held-vulnerability.test.ts     # what a cooldown leaves open, options to exit code
│   ├── vulnerable-versions.test.ts    # the built CLI against a local registry
│   ├── held-back-fixes.test.ts        # the built CLI: every report about a fix that the cooldown holds back
│   ├── vulnerable-in-cooldown.test.ts # the same CLI: each vulnerable package in one place, with its reason
│   ├── private-registry-names.test.ts     # which registry may learn which package name
│   └── private-registry-names-cli.test.ts # the same table with the built CLI
├── e2e/                     # Real npm, pnpm, Yarn and Bun, on a build (`pnpm build` first); run in CI
│   ├── package-managers.mjs # upgrades and installs from the public registry
│   ├── registries.mjs       # they ask the registries that the rows below expect
│   ├── release-age.mjs      # a cooldown means the same to inup and to them
│   └── run-scripts.mjs      # started from their scripts, inup asks the right registry
├── fixtures/                # Test fixtures and factories
│   ├── test-package/        # Sample package for integration detection tests
│   ├── private-registry-rows.ts       # the table: configs, and who is asked with them
│   ├── package-info-factory.ts        # makePackageInfo(overrides)
│   ├── selection-state-factory.ts     # makeSelectionState(overrides)
│   ├── performance-snapshot-factory.ts # makeSnapshot(overrides)
│   └── release-age-configs.mjs        # ways to write a cooldown, for integration and e2e tests
├── lab/                     # The built CLI in a real terminal: see lab/README.md
└── helpers/                 # Shared test infrastructure
    ├── setup.ts             # hoisted() wrapper around vi.hoisted
    ├── cli-project.ts       # createCliProject() — built CLI, registry and npm for one test file
    ├── known-advisories.ts  # knownFor() — what an audit found out, for unit tests
    ├── advisory-endpoint.ts # answers about advisories the way npm's bulk endpoint does
    ├── screen.ts            # screenOf(output) — what a terminal shows after it
    ├── registry-recorder.ts # recordRegistries() — one local server that gets every request
    ├── redirect-requests.cjs # the same for a CLI in a process of its own
    ├── fake-stdin.ts        # installFakeStdin() — raw-mode TTY stand-in
    ├── local-registry.mjs   # startRegistry() — made-up packages with publish times and advisories
    └── terminal-capture.ts  # captureStdout()/captureStderr() with geometry
```

## Running Tests

```bash
# Run all tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests with coverage (also enforces the coverage thresholds)
pnpm test:coverage
```

## Coverage Policy

Coverage is enforced as a **ratchet** in [vitest.config.ts](../vitest.config.ts)
(`coverage.thresholds`). `pnpm test:coverage` fails when line/statement/
function/branch coverage drops below the configured floor.

- When your change **raises** coverage meaningfully, raise the thresholds to
  just below the new actuals.
- Never lower a threshold to make a failing build pass — add tests instead.
- Excluded from coverage: type-only files, `src/cli.ts` (commander wiring,
  covered via `runCli` tests + integration), `src/index.ts` (re-export barrel),
  and `test/**` itself.
- Genuinely untestable code (e.g. `process.on('exit')` emergency handlers that
  only run during real process teardown) is marked with `/* v8 ignore start */`
  … `/* v8 ignore stop */` and a comment explaining why. Use this sparingly.

## Testing what a run prints and writes

A bug that people saw in a report, an exit code or a written file gets a test that
runs the built CLI, because parts that are right one by one can still add up to a
wrong report. **`createCliProject(packages, advisories)`**
([helpers/cli-project.ts](helpers/cli-project.ts)) builds the CLI once per test file
and starts an npm registry on this machine. `reset(files)` sets up a project,
`inup(args)` runs in it and returns stdout, stderr, the exit code and every advisory
request, and `read(path)` shows what is on the disk afterwards. Its `npm` installs
the lowest version each range allows, or refuses to; an `npm-locked.json` with
`{"name": "1.2.0"}` stands for a lockfile that keeps a version. No request leaves the
machine.

The advisory endpoint answers like npm's: only about the versions it was asked
about, and with only the ranges they are in. A stub that always returns every
advisory hides a missing question.

These runs are processes of their own, so they add nothing to the coverage. The
branches still need unit tests.

## Testing the interactive TUI

Two ways, and a change to the picker usually needs both. [The lab](lab/README.md) (`pnpm lab`) runs
the built CLI in a real terminal and checks what is on the screen. Unit tests pin down one cause at a
time, in-process and without a TTY:

- **`installFakeStdin()`** ([helpers/fake-stdin.ts](helpers/fake-stdin.ts))
  swaps `process.stdin` for a `PassThrough` with `isTTY = true` and a
  `setRawMode` spy. Real escape sequences decode through readline
  (`'\x1b[B'` → down arrow). A _bare_ ESC byte is only emitted after
  readline's 25ms `escapeCodeTimeout` — prefer letter keys (`i`, `?`, `t`) for
  closing modals, or pass a `waitMs` to `sendKeys`.
- **`captureStdout()`** ([helpers/terminal-capture.ts](helpers/terminal-capture.ts))
  spies on `process.stdout.write` and can fake `columns`/`rows`/`isTTY`.
- **Controller stubs**: `PackageInfoModalController` and
  `VulnerabilityAuditController` are stubbed as plain objects (see
  `interactive-session.test.ts`) so no network is touched.
- **Listener hygiene**: session tests assert `process.listenerCount('exit')`
  and `'SIGWINCH'` return to their baseline in `afterEach`.

### The user-config rule (important)

`configManager` ([src/shared/config/user-config.ts](../src/shared/config/user-config.ts))
is a module singleton that reads and **writes the user's real
`~/.config/inup/config.json`**. Any test that touches `StateManager`,
`ThemeManager`, `interactive-session`, or theme switching **must** mock it:

```typescript
vi.mock('../../../../src/shared/config/user-config', () => ({
  configManager: {
    getTheme: vi.fn(() => null),
    setTheme: vi.fn(),
    getFilters: vi.fn(() => null),
    setFilters: vi.fn(),
  },
}))
```

`git status --porcelain` must stay clean after `pnpm test` — a dirty tree or a
modified user config means a test is writing where it shouldn't.

### Color and ANSI assertions

[helpers/disable-color.ts](helpers/disable-color.ts) pins `chalk.level` to 0
before every test file, so no ANSI is emitted by default — locally and in CI
alike. (Under `pool: 'threads'` workers share the parent's stdout, so without
it a local TTY would turn colors on while CI keeps them off.) Still assert on
`stripAnsi`'d output (from `src/shared/terminal/text.ts`) when the text may be
styled, or pin `chalk.level` explicitly and restore it in `afterEach` when the
test is about the escape codes themselves.

### Keyboard assertions

Key bindings live in [src/features/interactive/keymap.ts](../src/features/interactive/keymap.ts)
(the single source of truth for dispatch, help overlay, footer, and README).
Look bindings up via `findBinding`/`KEY_BINDINGS` instead of hardcoding
letters.

## Test Types

### Unit Tests

Unit tests isolate a module and verify its behavior, mocking only what is
external to it (network, child processes, the user-config singleton). Notable
suites:

- **Interactive session** (`interactive-session.test.ts`) — drives the full
  TUI loop through a fake stdin: selection, confirmation, cancellation,
  modals, themes, resize, audit callbacks, and the no-raw-mode fallback.
- **Action dispatcher** (`action-dispatcher.test.ts`) — one test per input
  action against a real `StateManager` and stub controllers.
- **Renderers** (`renderer/*.test.ts`, `package-list.test.ts`, `modal.test.ts`,
  `package-info-sections.test.ts`) — pure string assertions on stripped output.
- **Network clients** (`github-client.test.ts`, `npm-registry-client.test.ts`,
  `vulnerability-checker.test.ts`) — `vi.stubGlobal('fetch', …)`; abort errors
  must rethrow, everything else degrades to null.
- **Registry** (`npm-registry.test.ts`) — `httpRequest` mocking with retry,
  ETag, and adaptive-concurrency paths.
- **Filesystem** (`filesystem.test.ts`, `io.test.ts`, `paths.test.ts`) — real
  temp dirs via `mkdtempSync`, cleaned up in `afterEach`.

### Integration Tests

Integration tests verify the tool works correctly with real package managers:

- **Package Manager Compatibility** ([package-managers.test.ts](integration/package-managers.test.ts))
  - npm / yarn / pnpm / bun detection and compatibility
  - Workspace detection for all package managers

## CI/CD Testing

### Every pull request ([ci.yml](../.github/workflows/ci.yml))

- **Quality**: formatting, lint, types, build, and the contents of the package.
- **Test**, on Ubuntu, macOS and Windows with Node 24, and on Ubuntu with the oldest supported
  Node: all unit and integration tests. Ubuntu with Node 24 also checks the coverage thresholds
  and the README badges.
- **Upgrade with real package managers**, a step of the Node 24 jobs: see below.

### Pull requests that change the native core ([native.yml](../.github/workflows/native.yml))

Builds and tests the Rust core on all 8 platforms. Every push to `main` runs it too.

### Real package managers

[test/e2e/package-managers.mjs](e2e/package-managers.mjs) upgrades a single package and a
workspace with the real npm, pnpm, Yarn and Bun, from the real registry. Then it checks that the
lockfile matches and that Node loads the new version.

```bash
pnpm build
node test/e2e/package-managers.mjs           # all four, side by side
node test/e2e/package-managers.mjs pnpm yarn # only these
```

## Writing Tests

### Unit Test Example

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

describe('YourModule', () => {
  let testDir: string

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'inup-test-'))
  })

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true })
  })

  it('should do something', () => {
    // Test implementation
    expect(true).toBe(true)
  })
})
```

### Integration Test Example

```typescript
describe('Integration Test', () => {
  it('should work with real package manager', () => {
    // Create test project
    execSync('npm init -y', { cwd: testDir })

    // Test inup functionality
    const { PackageManagerDetector } = require('../../src/shared/package-manager')
    const pm = PackageManagerDetector.detect(testDir)
    expect(pm.name).toBe('npm')
  })
})
```

## Best Practices

1. **Use temporary directories** for tests that create files
2. **Clean up after tests** in `afterEach` hooks — including restoring
   `process.stdin`/`stdout`, env vars (`vi.unstubAllEnvs`), globals
   (`vi.unstubAllGlobals`), and chalk levels
3. **Test edge cases** (invalid input, missing files, aborts, empty lists)
4. **Mock sparingly** — prefer real file system operations in temp dirs;
   mock the network, child processes, and the user-config singleton
5. **Keep tests fast** — unit tests should run in milliseconds; avoid real
   timers where fake timers work
6. **Test cross-platform** — use `os.tmpdir()` and `path.join`, never
   hardcoded `/tmp` or `~` (the suite runs on Windows in CI)

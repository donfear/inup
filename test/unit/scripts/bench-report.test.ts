import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHART_PATHS,
  describeChart,
  escapeXml,
  formatSeconds,
  joinNames,
  renderChart,
  renderDetails,
  renderHeadline,
  renderReadme,
  renderReleases,
  renderTables,
  replaceBlock,
  sortResults,
} from '../../../scripts/bench-report.mjs'

const timing = (median: number) => ({
  median,
  mean: median,
  stddev: 0.012,
  min: median - 0.02,
  max: median + 0.03,
  times: [median],
})

const environment = {
  os: 'Linux 6.8.0-1017-azure',
  image: 'ubuntu24 20261012.1',
  cpu: 'AMD EPYC 7763 64-Core Processor',
  cores: 4,
  memoryGb: 16,
  node: 'v24.11.0',
  hyperfine: '1.20.0',
  run: 'https://github.com/donfear/inup/actions/runs/1',
}

const tool = (id: string, name: string, display: string, updates: number | null) => ({
  id,
  name,
  version: id === 'inup' ? '1.8.6 (dcb4f0c)' : '1.0.0',
  display,
  updates,
})

const express = {
  schema: 1,
  date: '2026-10-21T12:00:00.000Z',
  runs: 10,
  fixture: {
    id: 'express',
    repo: 'expressjs/express',
    sha: '0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8',
    packageManager: 'npm',
    workspaces: false,
    manifests: 1,
    dependencies: 44,
  },
  environment,
  tools: [
    tool('inup', 'inup', 'inup --json', 22),
    tool('ncu', 'npm-check-updates', 'ncu --jsonUpgraded', 21),
    tool('npm-check', 'npm-check', 'npm-check --skip-unused', null),
    tool('pm', 'npm outdated', 'npm outdated --json', 13),
  ],
  skipped: [],
  results: {
    cold: { inup: timing(0.389), ncu: timing(0.726), 'npm-check': timing(1.2), pm: timing(0.9) },
    warm: { inup: timing(0.38), ncu: timing(0.72), 'npm-check': timing(1.1), pm: timing(0.13) },
  },
  picker: {
    tools: [
      tool('inup', 'inup', 'inup', null),
      tool('ncu', 'npm-check-updates', 'ncu --interactive', null),
    ],
    skipped: [{ id: 'pm', name: 'npm update -i', reason: 'npm has no interactive update' }],
    cold: { inup: timing(0.95), ncu: timing(0.86) },
    warm: { inup: timing(0.5), ncu: timing(0.84) },
  },
}

const vue = {
  ...express,
  fixture: {
    id: 'vue-core',
    repo: 'vuejs/core',
    sha: '65eae178383289b6a9f93505ab85017460f72395',
    packageManager: 'pnpm@12.11.2',
    workspaces: true,
    manifests: 22,
    dependencies: 69,
  },
  tools: [
    tool('inup', 'inup', 'inup --json', 26),
    tool('ncu', 'npm-check-updates', 'ncu --jsonUpgraded --workspaces', 25),
    tool('pm', 'pnpm outdated', 'pnpm outdated --recursive --format json', 27),
  ],
  skipped: [{ id: 'npm-check', name: 'npm-check', reason: 'no workspace support' }],
  results: {
    cold: { inup: timing(1.68), ncu: timing(18.348), pm: timing(2.1) },
    warm: { inup: timing(0.9), ncu: timing(5.6), pm: timing(0.8) },
  },
  picker: {
    tools: [
      tool('inup', 'inup', 'inup', null),
      tool('pm', 'pnpm update -i', 'pnpm update --interactive --latest --recursive', null),
    ],
    skipped: [
      { id: 'ncu', name: 'npm-check-updates', reason: 'asks about one package.json at a time' },
    ],
    cold: { inup: timing(1.81), pm: timing(2.41) },
    warm: { inup: timing(0.62), pm: timing(0.7) },
  },
}

const results = [express, vue]

/** The tables in rendered Markdown, in order. */
const tablesIn = (text: string) => text.split('\n\n').filter((block) => block.startsWith('| '))

describe('joinNames', () => {
  it('shares a common last word', () => {
    expect(joinNames(['npm outdated', 'pnpm outdated', 'bun outdated'])).toBe(
      'npm / pnpm / bun outdated'
    )
    expect(joinNames(['inup'])).toBe('inup')
    expect(joinNames(['npm outdated', 'yarn upgrade-interactive'])).toBe(
      'npm outdated / yarn upgrade-interactive'
    )
    expect(joinNames(['pnpm update -i', 'bun update -i', 'yarn upgrade-interactive'])).toBe(
      'pnpm / bun update -i / yarn upgrade-interactive'
    )
  })
})

describe('a repository where a tool did not run', () => {
  const yarn = {
    ...vue,
    fixture: { ...vue.fixture, id: 'backstage', repo: 'backstage/backstage' },
    tools: vue.tools.filter((t) => t.id !== 'pm'),
    skipped: [
      ...vue.skipped,
      {
        id: 'pm',
        name: 'yarn upgrade-interactive',
        reason: 'Yarn 2+ lists updates only in this interactive picker',
      },
    ],
    results: {
      cold: { inup: timing(6), ncu: timing(21) },
      warm: { inup: timing(1), ncu: timing(20) },
    },
  }

  it('keeps the row named for where it ran and shows a dash', () => {
    const [first] = tablesIn(renderTables([express, vue, yarn]))
    expect(first).toContain('| npm / pnpm outdated | 0.90 s | 2.10 s | — |')
  })

  it('says why on the details page', () => {
    expect(renderDetails([yarn])).toContain(
      '| yarn upgrade-interactive | — | not run: Yarn 2+ lists updates only in this interactive picker |  |  |'
    )
  })
})

describe('formatSeconds', () => {
  it('keeps two decimals under ten seconds and one above', () => {
    expect(formatSeconds(0.389)).toBe('0.39 s')
    expect(formatSeconds(1.6849)).toBe('1.68 s')
    expect(formatSeconds(18.348)).toBe('18.3 s')
  })
})

describe('sortResults', () => {
  it('orders repositories as the fixtures are declared, smallest first', () => {
    const unknown = { ...express, fixture: { ...express.fixture, id: 'other' } }
    expect(sortResults([unknown, vue, express]).map((r: typeof express) => r.fixture.id)).toEqual([
      'express',
      'vue-core',
      'other',
    ])
  })
})

describe('renderTables', () => {
  const tables = renderTables(results)
  const [first, repeat, pickerFirst, pickerRepeat] = tablesIn(tables)

  it('heads each column with the pinned repository and its size', () => {
    expect(first).toContain(
      '[expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8)<br><sub>1 package.json · 44 dependencies</sub>'
    )
    expect(first).toContain('<sub>22 package.json files · 69 dependencies</sub>')
    expect(repeat.split('\n')[0]).toBe(
      '| Repeat run | [expressjs/express](https://github.com/expressjs/express/tree/0dee2c52c7c873498f8ed7d8ee4ddd0a04d3ada8) | [vuejs/core](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) |'
    )
  })

  it('gives each tool a row, a dash where it did not run, and bolds the fastest', () => {
    expect(first).toContain('| inup | **0.39 s** | **1.68 s** |')
    expect(first).toContain('| npm-check-updates | 0.73 s | 18.3 s |')
    expect(first).toContain('| npm-check | 1.20 s | — |')
    expect(first).toContain('| npm / pnpm outdated | 0.90 s | 2.10 s |')
    expect(repeat).toContain('| inup | 0.38 s | 0.90 s |')
    expect(repeat).toContain('| npm / pnpm outdated | **0.13 s** | **0.80 s** |')
  })

  it('times the pickers in tables of their own', () => {
    expect(tables).toContain('### Listing outdated dependencies')
    expect(tables).toContain('### Opening the picker')
    expect(pickerFirst.split('\n')[0]).toMatch(/^\| First run \| \[expressjs\/express\]/)
    expect(pickerFirst).toContain('| inup | 0.95 s | **1.81 s** |')
    expect(pickerFirst).toContain('| npm-check-updates | **0.86 s** | — |')
    expect(pickerFirst).toContain('| pnpm update -i | — | 2.41 s |')
    expect(pickerRepeat).toContain('| inup | **0.50 s** | **0.62 s** |')
    expect(tables).toContain('Pickers run in a 160×50 terminal')
    expect(tables).toContain('downloads its native core')
  })

  it('leaves the pickers out when a result has none', () => {
    const { picker: _, ...listingOnly } = express
    const tables = renderTables([listingOnly])
    expect(tablesIn(tables)).toHaveLength(2)
    expect(tables).not.toContain('picker')
    expect(tables).not.toContain('Picker')
  })

  it('says how, where and when it was measured', () => {
    expect(tables).toContain('Median of 10 runs per tool')
    expect(tables).toContain('hyperfine](https://github.com/sharkdp/hyperfine) 1.20.0')
    expect(tables).toContain(
      'GitHub Actions ubuntu24 20261012.1, 4 CPUs, Node v24.11.0, 21 Oct 2026'
    )
    expect(tables).toContain(
      "inup runs with `--no-audit`: the other tools don't check for vulnerabilities, so it skips its check too."
    )
  })

  it('says when inup ran on its native core, which then downloads nothing', () => {
    const native = renderTables(results.map((result) => ({ ...result, inupCore: 'native' })))
    expect(native).toContain('inup runs on its native (Rust) core, built from the same commit.')
    expect(native).not.toContain('downloads its native core')
  })

  it('falls back to the OS name off GitHub Actions', () => {
    const local = { ...express, environment: { ...environment, image: null, cores: 1 } }
    expect(renderTables([local])).toContain('on Linux 6.8.0-1017-azure, 1 CPU,')
  })
})

describe('renderReadme', () => {
  const readme = renderReadme(results)

  it('opens with the heading and shows the chart for both themes', () => {
    expect(readme.startsWith('## Speed\n\n')).toBe(true)
    expect(readme).toContain(
      `<source media="(prefers-color-scheme: dark)" srcset="${CHART_PATHS.dark}">`
    )
    expect(readme).toContain(`src="${CHART_PATHS.light}"`)
  })

  it('describes the chart in its alt text', () => {
    expect(readme).toContain(
      'alt="First-run times in seconds. expressjs/express: inup 0.39 s, npm-check-updates 0.73 s, npm-check 1.20 s, npm outdated 0.90 s; vuejs/core: inup 1.68 s'
    )
  })

  it('folds the tables away under the chart', () => {
    expect(readme).toContain(
      '<details>\n<summary>All timings</summary>\n\n### Listing outdated dependencies'
    )
    expect(readme).toContain('</details>')
  })

  it('links to the method', () => {
    expect(readme).toContain(
      "[How it's measured, tool versions and exact commands](docs/guide/benchmarks.md)"
    )
  })
})

describe('renderHeadline', () => {
  it("claims inup's largest first-run lead, rounded down, over the tools that ran", () => {
    expect(renderHeadline(results)).toBe(
      'On a first run, inup lists outdated dependencies up to 10× faster than npm-check-updates on these repositories.'
    )
  })

  it('joins several tools', () => {
    const withTaze = {
      ...vue,
      tools: [...vue.tools, tool('taze', 'taze', 'taze -r', 20)],
      results: { ...vue.results, cold: { ...vue.results.cold, taze: timing(5.1) } },
    }
    expect(renderHeadline([withTaze])).toBe(
      'On a first run, inup lists outdated dependencies up to 10× faster than npm-check-updates and up to 3× faster than taze on these repositories.'
    )
  })

  it('claims nothing under a twofold lead, and the README leaves the line out', () => {
    expect(renderHeadline([express])).toBeNull()
    expect(renderReadme([express])).not.toContain('On a first run')
  })
})

describe('renderDetails', () => {
  const details = renderDetails(results)

  it('names each pinned repository with its package manager and size', () => {
    expect(details).toContain('### vuejs/core')
    expect(details).toContain(
      '[`vuejs/core@65eae17`](https://github.com/vuejs/core/tree/65eae178383289b6a9f93505ab85017460f72395) · pnpm@12.11.2 · 22 package.json files · 69 dependencies'
    )
  })

  it('lists version, spread and updates found for each tool, and why one did not run', () => {
    expect(details).toContain(
      '| inup | 1.8.6 (dcb4f0c) | **1.68 s** ± 0.01<br><sub>1.66–1.71</sub> | 0.90 s ± 0.01<br><sub>0.88–0.93</sub> | 26 |'
    )
    expect(details).toContain('| npm-check | 1.0.0 | 1.20 s ± 0.01<br><sub>1.18–1.23</sub> |')
    expect(details).toContain('| — |\n')
    expect(details).toContain('| npm-check | — | not run: no workspace support |  |  |')
  })

  it('lists the pickers with their commands', () => {
    expect(details).toContain('#### Opening the picker')
    expect(details).toContain(
      '| pnpm update -i | 1.0.0 | 2.41 s ± 0.01<br><sub>2.39–2.44</sub> | 0.70 s ± 0.01<br><sub>0.68–0.73</sub> |'
    )
    expect(details).toContain(
      '| npm-check-updates | — | not run: asks about one package.json at a time |  |'
    )
    expect(details).toContain(
      'Commands, run in the repository root in a 160×50 terminal:\n\n```sh\ninup\npnpm update --interactive --latest --recursive\n```'
    )
  })

  it('shows the exact commands and the machine', () => {
    expect(details).toContain(
      '```sh\ninup --json\nncu --jsonUpgraded --workspaces\npnpm outdated --recursive --format json\n```'
    )
    expect(details).toContain(
      'Measured 21 Oct 2026 on GitHub Actions ubuntu24 20261012.1 · Linux 6.8.0-1017-azure · AMD EPYC 7763 64-Core Processor · 4 CPUs · 16 GB · Node v24.11.0 · hyperfine 1.20.0 · [workflow run](https://github.com/donfear/inup/actions/runs/1).'
    )
  })
})

describe('renderChart', () => {
  it('draws one panel per repository, fastest first, inup in the accent color', () => {
    const svg = renderChart(results, 'light')
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
    expect(svg.trimEnd().endsWith('</svg>')).toBe(true)
    expect(svg.match(/fill="#2a78d6"/g)).toHaveLength(2)
    const labels = [...svg.matchAll(/<text[^>]*dominant-baseline="central"[^>]*>([^<]+)<\/text>/g)]
      .map((match) => match[1])
      .filter((label) => !label.endsWith(' s'))
    expect(labels).toEqual([
      'inup',
      'npm-check-updates',
      'npm outdated',
      'npm-check',
      'inup',
      'pnpm outdated',
      'npm-check-updates',
    ])
  })

  it('scales each panel to its slowest tool', () => {
    const svg = renderChart(results, 'dark')
    const widths = [...svg.matchAll(/<path d="M150 [\d.]+h([\d.]+)/g)].map(
      (match) => Number(match[1]) + 4
    )
    // The slowest bar in each panel spans the whole bar area (720 - 150 - 64).
    expect(widths.filter((width) => Math.abs(width - 506) < 0.001)).toHaveLength(2)
    expect(svg).toContain('fill="#3987e5"')
  })

  it('escapes text', () => {
    const odd = { ...vue, fixture: { ...vue.fixture, repo: 'a&b/<c>' } }
    expect(renderChart([odd], 'light')).toContain('a&amp;b/&lt;c&gt;')
    expect(escapeXml('"x"')).toBe('&quot;x&quot;')
  })

  it('describes every bar', () => {
    expect(describeChart([vue])).toBe(
      'vuejs/core: inup 1.68 s, npm-check-updates 18.3 s, pnpm outdated 2.10 s'
    )
  })
})

describe('replaceBlock', () => {
  const page = 'intro\n<!-- BENCHMARK:START -->\nold\n<!-- BENCHMARK:END -->\noutro\n'

  it('replaces only what sits between the markers', () => {
    const updated = replaceBlock(page, 'BENCHMARK', 'new')
    expect(updated).toBe('intro\n<!-- BENCHMARK:START -->\nnew\n<!-- BENCHMARK:END -->\noutro\n')
    expect(replaceBlock(updated, 'BENCHMARK', 'new')).toBe(updated)
  })

  it('fails without both markers', () => {
    expect(() => replaceBlock('intro\n', 'BENCHMARK', 'new')).toThrow('<!-- BENCHMARK:START -->')
    expect(() =>
      replaceBlock('<!-- BENCHMARK:END -->\n<!-- BENCHMARK:START -->', 'BENCHMARK', 'new')
    ).toThrow()
  })
})

describe('renderReleases', () => {
  const releases = {
    tools: [
      tool('inup', 'inup', 'inup --json --no-audit', 30),
      tool('inup@1.9.1', 'inup 1.9.1', 'inup --json --no-audit', 31),
    ],
    skipped: [],
    results: {
      cold: { inup: timing(1.2), 'inup@1.9.1': timing(1) },
      warm: { inup: timing(0.45), 'inup@1.9.1': timing(0.5) },
    },
    picker: {
      cold: { inup: timing(2), 'inup@1.9.1': timing(2) },
      warm: { inup: timing(1), 'inup@1.9.1': timing(0.8) },
    },
  }
  const compared = { ...express, releases }

  it('says how far the build is from each release, in a table of its own', () => {
    const summary = renderReleases([compared])
    expect(summary).toContain('### This build against earlier releases')
    expect(summary).toContain('| Listing, first run | [expressjs/express](')
    expect(summary).toContain('| this build | 1.20 s |')
    expect(summary).toContain('| inup 1.9.1 | 1.00 s (build +20 %) |')
    expect(summary).toContain('| inup 1.9.1 | 0.50 s (build −10 %) |')
    expect(summary).toContain('| inup 1.9.1 | 2.00 s (build ±0 %) |')
    expect(summary).toContain('| Picker, repeat run |')
    expect(summary).toContain('| Updates found |')
    expect(summary).toContain('| inup 1.9.1 | 31 |')
  })

  const audited = {
    ...compared,
    releases: {
      ...releases,
      audit: {
        results: {
          cold: { inup: timing(1.5), 'inup@1.9.1': timing(1) },
          warm: { inup: { ...timing(0.9), failed: 2 }, 'inup@1.9.1': { failed: 10 } },
        },
        picker: {
          cold: { inup: timing(3), 'inup@1.9.1': timing(3) },
          warm: { inup: timing(2), 'inup@1.9.1': timing(2) },
        },
      },
    },
  }

  it('has rows of their own for the runs with the audit on, with the spread', () => {
    const summary = renderReleases([audited])
    const [without, withIt] = summary.split('### With the security audit on')
    expect(without).not.toContain('Audit on')
    expect(withIt).toContain('no other tool has an audit')
    expect(withIt).toContain(
      "These runs wait for npm's advisory service, whose speed varies. Each cell is the median, with the fastest and the slowest run in brackets."
    )
    for (const title of ['listing, first run', 'listing, repeat run', 'picker, first run']) {
      expect(withIt).toContain(`| Audit on: ${title} |`)
    }
    expect(withIt).toContain('| Audit on: picker, repeat run |')
    expect(withIt).toContain('| this build | 1.50 s [1.48–1.53] |')
    expect(withIt).toContain('| inup 1.9.1 | 1.00 s [0.98–1.03] (build +50 %) |')
    expect(withIt).toContain('| inup 1.9.1 | – |')
  })

  it('says which runs do not count, where the advisory service did not answer', () => {
    const summary = renderReleases([audited])
    const why = 'the advisory request failed or did not finish'
    expect(summary).toContain(
      `- this build on expressjs/express, listing, repeat run: 2 runs left out, ${why}`
    )
    expect(summary).toContain(
      `- inup 1.9.1 on expressjs/express, listing, repeat run: 10 runs left out, ${why}`
    )
  })

  it('says why, where a job has no runs with the audit', () => {
    const none = { ...vue, releases: { ...releases, audit: { reason: 'Command failed: x' } } }
    const summary = renderReleases([audited, none])
    expect(summary).toContain('| this build | 1.50 s [1.48–1.53] | – |')
    expect(summary).toContain('- with the audit on, vuejs/core: `Command failed: x`')
    expect(renderReleases([compared])).not.toContain('security audit')
  })

  it('shows what was measured before a part failed, and says why the rest is not there', () => {
    const { results } = audited.releases.audit
    const part = {
      ...express,
      releases: {
        ...releases,
        picker: {},
        reason: 'y was still busy',
        audit: { results, picker: {}, reason: 'x was still busy' },
      },
    }
    const summary = renderReleases([part])
    expect(summary).toContain('| inup 1.9.1 | 1.00 s (build +20 %) |')
    expect(summary).toContain('| inup 1.9.1 | 1.00 s [0.98–1.03] (build +50 %) |')
    expect(summary).toContain('- the rest on expressjs/express: `y was still busy`')
    expect(summary).toContain('- with the audit on, expressjs/express: `x was still busy`')
    expect(summary).toContain('listing, repeat run: 2 runs left out')
  })

  it('says nothing without releases', () => {
    expect(renderReleases([express])).toBeNull()
  })

  // The jobs run on machines of their own: one can fail to install what another got.
  it('shows a gap, and why, where a release was not timed in one job', () => {
    const without = {
      ...vue,
      releases: {
        ...releases,
        tools: releases.tools.slice(0, 1),
        skipped: [{ id: 'inup@1.9.1', name: 'inup 1.9.1', reason: 'Command failed: `npm`' }],
        results: { cold: { inup: timing(1.2) }, warm: { inup: timing(0.45) } },
        picker: { cold: { inup: timing(2) }, warm: { inup: timing(1) } },
      },
    }
    const newer = {
      ...express,
      releases: {
        ...releases,
        tools: [...releases.tools, tool('inup@1.9.2', 'inup 1.9.2', 'inup --json', 32)],
        results: {
          cold: { ...releases.results.cold, 'inup@1.9.2': timing(1.2) },
          warm: { ...releases.results.warm, 'inup@1.9.2': timing(0.45) },
        },
        picker: {
          cold: { ...releases.picker.cold, 'inup@1.9.2': timing(2) },
          warm: { ...releases.picker.warm, 'inup@1.9.2': timing(1) },
        },
      },
    }
    for (const results of [
      [newer, without],
      [without, newer],
    ]) {
      const summary = renderReleases(results)
      const rows = summary.split('\n').filter((line: string) => line.startsWith('| inup 1.9.'))
      // Five tables, two releases.
      expect(rows).toHaveLength(10)
      expect(rows.filter((row: string) => row.startsWith('| inup 1.9.1 |'))).toHaveLength(5)
      for (const row of rows) expect(row).toContain(' – |')
      expect(summary).toContain("- inup 1.9.1 on vuejs/core: `Command failed: 'npm'`")
      expect(summary).toContain('- inup 1.9.2 on vuejs/core: `not compared`')
    }
  })

  it('says why, where no release at all could be timed', () => {
    const skipped = [{ id: 'inup@1.9.1', name: 'inup 1.9.1', reason: 'no such version' }]
    const nothing = { tools: [], skipped, results: {}, picker: {} }
    const summary = renderReleases([{ ...express, releases: nothing }])
    expect(summary).toContain('| this build | – |')
    expect(summary).toContain('| inup 1.9.1 | – |')
    expect(summary).toContain('- inup 1.9.1 on expressjs/express: `no such version`')
  })

  it('is written beside the tables, for the job summary', () => {
    // The real path: the script compares the path it was started with to the one it is loaded from.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'inup-bench-report-')))
    try {
      const put = (path: string, text: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      for (const script of ['bench-report.mjs', 'bench-compare.mjs']) {
        put(join('scripts', script), readFileSync(join('scripts', script), 'utf8'))
      }
      const markers = '<!-- BENCHMARK:START -->\n<!-- BENCHMARK:END -->\n'
      put('README.md', markers)
      put('docs/guide/benchmarks.md', markers)
      put('bench-results/express.json', JSON.stringify(compared))
      const run = spawnSync(
        process.execPath,
        [join(root, 'scripts', 'bench-report.mjs'), join(root, 'bench-results', 'express.json')],
        { encoding: 'utf8' }
      )
      expect(run.status, run.stderr).toBe(0)
      const releasesFile = join(root, 'bench-results', 'releases.md')
      expect(readFileSync(releasesFile, 'utf8')).toBe(`${renderReleases([compared])}\n`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('leaves what is published as it is', () => {
    expect(renderReadme([compared])).toBe(renderReadme([express]))
    expect(renderDetails([compared])).toBe(renderDetails([express]))
    expect(renderTables([compared])).toBe(renderTables([express]))
    expect(renderChart([compared], 'light')).toBe(renderChart([express], 'light'))
  })
})

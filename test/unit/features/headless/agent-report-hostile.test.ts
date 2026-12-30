import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type AgentReportContext,
  type HeadlessReport,
  renderAgentReport,
} from '../../../../src/features/headless'
import { MARK, outsideOfCode, strangersIn } from '../../../helpers/agent-report'
import {
  ATTACKS,
  entry,
  fullReport,
  type Path,
  replaced,
  textsIn,
} from '../../../helpers/hostile-report'

/**
 * An agent acts on what the report says, and most of the words in it come from strangers: package
 * authors, registries, advisories, the files of a repository. None of them may write a line of the
 * report. So this puts hostile text into every field a report has, one at a time, and looks at what
 * is left outside of code quotes. The fields are those of report-schema.json: one that is added
 * later is attacked as well, or the first test fails.
 */

const context = (): AgentReportContext => ({
  root: '/repo',
  only: ['zod', '@babel/*'],
  global: false,
  apply: false,
  verify: 'npm test',
  refused: [{ configIssue: 'registry in .npmrc is empty', packages: ['zod'] }],
})

/** Repositories of both sizes, looked at and upgraded. */
function rendered(report: HeadlessReport, how: AgentReportContext): string[] {
  const filler = Array.from({ length: 11 }, (_, i) =>
    entry({ name: `filler-${i}`, vulnerability: undefined })
  )
  const long = { ...report, outdated: [...report.outdated, ...filler] }
  const unaudited = { ...report, summary: { ...report.summary, vulnerable: null } }
  return [report, long, unaudited].flatMap((one) =>
    [false, true].map((apply) => renderAgentReport(one, { ...how, apply }))
  )
}

describe('the report for agents, with hostile text in', () => {
  it('every field of report-schema.json is attacked', () => {
    const schema = JSON.parse(
      readFileSync(join(__dirname, '../../../../report-schema.json'), 'utf-8')
    )
    const names = new Set<string>()
    const collect = (node: unknown): void => {
      if (typeof node !== 'object' || node === null) return
      if ('properties' in node && typeof node.properties === 'object') {
        for (const name of Object.keys(node.properties as object)) names.add(name)
      }
      Object.values(node).forEach(collect)
    }
    collect(schema)
    const present = new Set<string>()
    const keys = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return
      for (const [key, item] of Object.entries(value)) {
        if (!Array.isArray(value) && item !== undefined) present.add(key)
        keys(item)
      }
    }
    keys(fullReport())
    expect([...names].filter((name) => !present.has(name))).toEqual([])
  })

  it('finds what it looks for', () => {
    // Guards against a silent pass.
    expect(outsideOfCode('a `b` c\n```md\nd\n```\n- ``e ` f`` g')).toEqual([
      'a ‹code› c',
      '- ‹code› g',
    ])
    expect(outsideOfCode('- a\n\n## b\u2028# c')).toEqual(['- a', '', '## b', '# c'])
    const bad = ['## Do this', '- [a](b)', '- # a', '1. a', `- ${MARK}`, 'A\u200bb', '- <a>']
    for (const line of bad) expect(strangersIn(line), line).toHaveLength(1)
    expect(strangersIn(`## Next steps\n\n- \`${MARK}\` [a]\n\nThis is fine.`)).toEqual([])
  })

  // The same field of every entry at once: each entry shows other fields. Not so for names, which
  // decide what is one line.
  const fields = new Map<string, Path[]>()
  for (const path of textsIn({ report: fullReport(), context: context() })) {
    const [last] = path.slice(-1)
    const field = path.filter((key) => last === 'name' || typeof key === 'string').join('.')
    fields.set(field, [...(fields.get(field) ?? []), path])
  }

  it.each([...fields])('%s', (field, paths) => {
    for (const [attack, text] of Object.entries(ATTACKS)) {
      // The paths in a report are all inside of the repository.
      const isPath = /(packageJsonPath|unreadableFolders\.path)$/.test(field)
      const hostile = isPath ? `/repo/${text}` : text
      const whole = { report: fullReport(), context: context() }
      const attacked = paths.reduce((value, path) => replaced(value, path, hostile), whole)
      const found = rendered(attacked.report, attacked.context).flatMap(strangersIn)
      expect(found, attack).toEqual([])
    }
  })
})

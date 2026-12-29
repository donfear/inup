import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Without a language, `localeCompare` and its relatives take the one of the machine: `zod` stands before
 * `typescript` in Estonia, and a report in CI differs from the same report at a desk. Each call says
 * 'en', which is also the only language that V8 has a fast path for.
 */
const ROOT = resolve(__dirname, '../..')
const FOLDERS = ['src', 'action', 'scripts', 'test/lab']

/** The calls that leave the language open. What a call is given may have brackets of its own. */
function callsWithoutLanguage(source: string): string[] {
  const calls = source.matchAll(
    /(?:\.localeCompare|\.toLocale[A-Z]\w*|\bIntl\.\w+)(?=\(((?:[^()]|\([^()]*\))*)\))/g
  )
  return [...calls].filter(([, given]) => !/['"]en\b/.test(given)).map(([call]) => call)
}

const sources = FOLDERS.flatMap((folder) =>
  readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
)

describe('the language of the machine', () => {
  it('decides nothing in what inup says', () => {
    expect(sources.length).toBeGreaterThan(100)

    const open = sources.flatMap((file) =>
      callsWithoutLanguage(readFileSync(file, 'utf8')).map(
        (call) => `${relative(ROOT, file)}: ${call}`
      )
    )

    expect(open).toEqual([])
  })

  it.each([
    'a.localeCompare(b)',
    "a.localeCompare(b.toLocaleLowerCase(), 'en')",
    'a.localeCompare(b.name, undefined, { numeric: true })',
    'count.toLocaleString()',
    'name.toLocaleLowerCase()',
    'new Intl.Collator()',
  ])('finds %s', (source) => expect(callsWithoutLanguage(source)).toEqual([expect.any(String)]))

  it.each([
    "a.localeCompare(String(b), 'en')",
    "a.localeCompare(b, 'en')",
    "a.localeCompare(\n  b,\n  'en'\n)",
    "date.toLocaleDateString('en-GB')",
    "new Intl.NumberFormat('en')",
  ])('takes %s', (source) => expect(callsWithoutLanguage(source)).toEqual([]))
})

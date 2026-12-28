import { expect } from 'vitest'
import type { HeadlessReport } from '../../src/features/headless'
import { MARK } from './agent-report'

/** What the first line of the pull request counts, by the words behind each number. */
export function countsIn(body: string): Record<string, number> {
  const [line] = body.split('\n').filter((one) => one.startsWith('Scanned '))
  const counts = Array.from(line.matchAll(/\*\*(\d+)\*\* ([^,:(*]+?)(?= \(|[,:.)]|$)/g))
  return Object.fromEntries(counts.map(([, count, words]) => [words, Number(count)]))
}

/** The numbers in the text are those of the report, and of what is on the disk after it. */
export function expectSameCounts(body: string, { summary, outdated }: HeadlessReport) {
  expect(countsIn(body)).toMatchObject({
    'declared dependencies': summary.total,
    outdated: summary.outdated,
    'upgraded in this PR': summary.applied,
    'with a newer version outside the declared range': summary.major,
    ...(summary.vulnerable === null ? {} : { 'with a known vulnerability': summary.vulnerable }),
  })
  expect(outdated.filter((entry) => entry.applied !== undefined)).toHaveLength(summary.applied)
}

/** The lines under a heading, up to the next one. */
export function sectionIn(body: string, heading: string): string[] {
  const [, rest] = body.split(`\n### ${heading}\n\n`)
  return rest === undefined ? [] : rest.split(/\n\n(?=###|---)/)[0].split('\n')
}

/** The upgrades that the text says are in the pull request, as `name from → to`. */
export function appliedIn(body: string): string[] {
  return sectionIn(body, '✅ Applied in this PR').map((line) => {
    const [, name, from, to] = /^- `(.+?)` (`.+`) → (`.+?`) \(/.exec(line) ?? []
    return `${name} ${from} → ${to}`.replaceAll('`', '')
  })
}

/** The same value with every list in it in another order, for each `seed` another one. */
export function shuffled<T>(value: T, seed: number): T {
  let state = seed
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node
        .map((item) => ({ item: visit(item), place: random() }))
        .sort((a, b) => a.place - b.place)
        .map(({ item }) => item)
    }
    if (typeof node !== 'object' || node === null) return node
    return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, visit(item)]))
  }
  return visit(value) as T
}

const CODE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g
const OWN_LINKS =
  /\[(GHSA-[\w-]+)\]\(https:\/\/github\.com\/advisories\/\1\)|\[inup\]\(https:\/\/github\.com\/donfear\/inup\)/g
const OWN_LINE =
  /^$|^#{2,3} (\p{Emoji}|Updates$)|^\|(---\|)+$|^\| .+ \|$|^ {0,2}- (?![-#>*+]|\d+[.)] )|^>( |$)|^---$|^[_A-Za-z🤖]/u

/**
 * What a reader on GitHub would see as the text's own although a stranger wrote it: everything
 * outside of code that has the mark, is a link, a mention, a tag or an unknown kind of line, and
 * table rows with cells of their own. GitHub looks for the cells of a table before it looks for code.
 */
export function strangersIn(body: string): string[] {
  let columns = 0
  return body.split(/\r\n|[\n\r\v\f\u2028\u2029\u0085]/).filter((line) => {
    if (/(?! )[\p{Cc}\p{Z}]|(?![\ufe0f])\p{DI}/u.test(line)) return true
    let parts = [line]
    if (line.startsWith('|')) {
      parts = line.split(/(?<!\\)\|/)
      if (columns === 0) columns = parts.length
      if (parts.length !== columns) return true
    } else {
      columns = 0
    }
    const seen = parts
      .map((part) => part.replaceAll('\\|', '|').replace(CODE, '‹code›'))
      .join('|')
      .replace(OWN_LINKS, '‹link›')
    return (
      !OWN_LINE.test(line) ||
      seen.includes(MARK) ||
      /evil|@|https?:|www\.|\]\(|\]:|`|~~~|<[a-z/!]/i.test(seen)
    )
  })
}

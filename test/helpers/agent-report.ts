import { expect } from 'vitest'

/** Put this into every text of a stranger: it must never be seen outside of code. */
export const MARK = 'HOSTILE'

/**
 * Code quotes, as GitHub reads them: 80 backticks at most start one. Longer runs are plain text, and
 * so is what stands behind them.
 */
export const CODE = /(?<!`)(`{1,80})(?!`)(.+?)(?<!`)\1(?!`)/g

/** The report without what is inside of code quotes and fences, as Markdown reads them. */
export function outsideOfCode(report: string): string[] {
  const lines: string[] = []
  let fence: string | undefined
  for (const line of report.split(/\r\n|[\n\r\v\f\u2028\u2029\u0085]/)) {
    if (fence !== undefined) {
      if (line.trim() === fence) fence = undefined
      continue
    }
    fence = /^(`{3,})[^`]*$/.exec(line)?.[1]
    if (fence !== undefined) continue
    lines.push(line.replace(CODE, '‹code›'))
  }
  expect(fence, 'a fence is left open').toBeUndefined()
  return lines
}

const HEADINGS =
  /^(# inup report|## (Next steps|Upgraded|Versions only, no install|Vulnerable: .*|Compatible updates|Updates outside the declared range|Breaking updates|Peer ranges, which inup never writes|Too new: .*|Newer versions that inup does not offer|Not checked|Release notes: .*)|### .*)$/

const UNSEEN = /(?!\n)[\p{Cc}\u2028\u2029\p{DI}]/u
const LINE = /^$|^[A-Z][^#]*$|^ {0,2}- (?![-#>*+]|\d+[.)] )/

/** What in the report inup didn't write itself, although it reads as if it had. */
export function strangersIn(report: string): string[] {
  const unseen = UNSEEN.exec(report)
  const around = unseen && report.slice(Math.max(0, unseen.index - 20), unseen.index + 20)
  const found = unseen ? [`an invisible character in ${JSON.stringify(around)}`] : []
  for (const line of new Set(outsideOfCode(report))) {
    if (
      line.includes(MARK) ||
      /evil|\]\(|\]:|~~~|```|<[a-z/!]/i.test(line) ||
      !(line.startsWith('#') ? HEADINGS : LINE).test(line)
    ) {
      found.push(line)
    }
  }
  return found
}

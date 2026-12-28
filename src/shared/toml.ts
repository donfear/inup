import { asTable } from './fs/io'

/** Blanks, line breaks and comments, which a list or an inline table may have between its parts. */
const GAP = String.raw`(?:\s|#[^\n]*\n)*`
const token = (pattern: string): RegExp => new RegExp(pattern, 'y')

const LINE_END = token(String.raw`[ \t\r]*(?:#[^\n]*)?(?:\n|$)`)
const KEY = token(String.raw`\s*(?:([\w-]+)|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)')[ \t]*`)
const DOT = token(String.raw`\.`)
const EQUALS = token(String.raw`=[ \t]*`)
const LIST_OF_TABLES = token(String.raw`[ \t]*\[\[`)
const LIST_OF_TABLES_END = token(String.raw`\]\]`)
const TABLE = token(String.raw`[ \t]*\[`)
const TABLE_END = token(String.raw`\]`)
const LONG_STRING = token(
  String.raw`"""(?:\r?\n)?((?:[^\\]|\\[\s\S])*?)"""(?!")|'''(?:\r?\n)?([\s\S]*?)'''(?!')`
)
const STRING = token(String.raw`"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'`)
const LIST = token(String.raw`\[${GAP}`)
const LIST_END = token(String.raw`${GAP}\]`)
const INLINE_TABLE = token(String.raw`\{${GAP}`)
const INLINE_TABLE_END = token(String.raw`${GAP}\}`)
const COMMA = token(`${GAP},${GAP}`)
/** Numbers, dates, `true` and `false`. */
const BARE = token(String.raw`[\w+.:-]+(?: \d\d:[\w+.:-]+)?`)

const ESCAPE = /\\(?:\s*\n\s*|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([\s\S]))/g
const ESCAPED: Record<string, string> = { b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t' }

const unescaped = (text: string): string =>
  text.replace(ESCAPE, (_, short?: string, long?: string, char = '') => {
    const code = short ?? long
    return code ? String.fromCodePoint(Number.parseInt(code, 16)) : (ESCAPED[char] ?? char)
  })

/**
 * Reads the TOML of a bunfig.toml. One thing is simpler than in TOML: `true`, `false` and dates come
 * back as text. An error names the line and never quotes it, because it may hold a token.
 */
export function parseToml(text: string): Record<string, unknown> {
  let at = 0
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at
    const match = pattern.exec(text)
    if (match) at = pattern.lastIndex
    return match
  }
  const fail = (): never => {
    throw new SyntaxError(`line ${text.slice(0, at).split('\n').length} is not valid TOML`)
  }
  const need = (pattern: RegExp): RegExpExecArray => take(pattern) ?? fail()

  const newTable = (): Record<string, unknown> => Object.create(null)
  const readKey = (): string[] => {
    const path: string[] = []
    do {
      const [, bare, basic, literal] = need(KEY)
      path.push(bare ?? literal ?? unescaped(basic))
    } while (take(DOT))
    return path
  }
  const tableAt = (path: string[], from: Record<string, unknown>): Record<string, unknown> =>
    path.reduce<Record<string, unknown>>((table, name) => {
      table[name] ??= newTable()
      // What follows a `[[list]]` belongs to the last table in there.
      const found = Array.isArray(table[name]) ? table[name].at(-1) : table[name]
      const inner = asTable(found)
      return inner === found ? inner : fail()
    }, from)
  const readSetting = (table: Record<string, unknown>): void => {
    const path = readKey()
    need(EQUALS)
    const [name] = path.splice(-1)
    const parent = tableAt(path, table)
    if (name in parent) fail()
    parent[name] = readValue()
  }
  const readUntil = (end: RegExp, readItem: () => void): void => {
    while (!take(end)) {
      readItem()
      if (!take(COMMA)) {
        need(end)
        return
      }
    }
  }
  const readValue = (): unknown => {
    const string = take(LONG_STRING) ?? take(STRING)
    if (string) return string[2] ?? unescaped(string[1])
    if (take(LIST)) {
      const list: unknown[] = []
      readUntil(LIST_END, () => list.push(readValue()))
      return list
    }
    if (take(INLINE_TABLE)) {
      const table = newTable()
      readUntil(INLINE_TABLE_END, () => readSetting(table))
      return table
    }
    const [bare] = need(BARE)
    const number = Number(bare.replaceAll('_', ''))
    return Number.isNaN(number) ? bare : number
  }

  const root = newTable()
  let table = root
  while (at < text.length) {
    if (take(LINE_END)) continue
    if (take(LIST_OF_TABLES)) {
      const path = readKey()
      need(LIST_OF_TABLES_END)
      const [name] = path.splice(-1)
      const parent = tableAt(path, root)
      parent[name] ??= []
      const list = parent[name]
      if (!Array.isArray(list)) return fail()
      table = newTable()
      list.push(table)
    } else if (take(TABLE)) {
      const path = readKey()
      need(TABLE_END)
      const [name] = path.splice(-1)
      const parent = tableAt(path, root)
      if (Array.isArray(parent[name])) fail()
      table = tableAt([name], parent)
    } else {
      readSetting(table)
    }
    need(LINE_END)
  }
  return root
}

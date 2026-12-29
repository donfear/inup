/** What npm allows in a name, or allowed once, in the order of English rules, without the capitals. */
const ENGLISH_ORDER = "_-!.'()@*/~0123456789abcdefghijklmnopqrstuvwxyz"

/** By character code: its place in that order, from 1. A capital shares the place of its letter. */
const PLACES = new Uint8Array(128)
for (let i = 0; i < ENGLISH_ORDER.length; i++) {
  PLACES[ENGLISH_ORDER.charCodeAt(i)] = i + 1
  PLACES[ENGLISH_ORDER[i].toUpperCase().charCodeAt(0)] = i + 1
}

/**
 * List order for package names, wherever inup shows or looks them up: scoped packages first,
 * then by name. The picker's rows, the order registry lookups go out in and the `--json` report
 * all follow it, so lookups come back roughly in the order the list shows them.
 *
 * By the rules of English on every machine: with those of the machine, `zod` stands before
 * `typescript` in Estonia. ICU has those rules and takes several milliseconds to start, so for the
 * characters of npm names they are applied here. Two names that ICU, asked for the rest, sees no
 * difference in go by their characters.
 */
export function comparePackageNames(a: string, b: string): number {
  const aIsScoped = a.startsWith('@')
  const bIsScoped = b.startsWith('@')
  if (aIsScoped && !bIsScoped) return -1
  if (!aIsScoped && bIsScoped) return 1
  return compareAsEnglish(a, b) ?? (a.localeCompare(b, 'en') || Number(a > b) - Number(a < b))
}

/**
 * `a.localeCompare(b, 'en')` for two names of the characters above, undefined where another one is
 * met before the answer is known. It runs for every pair of a sort, so it makes no string and stops
 * where the names differ: what follows cannot change which of two characters comes first.
 */
function compareAsEnglish(a: string, b: string): number | undefined {
  // Case only counts between names that are alike without it, and the small letter goes first,
  // against the order of the codes.
  let byCase = 0
  const shared = Math.min(a.length, b.length)
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i)
    const y = b.charCodeAt(i)
    // Past the table there is no entry, which counts as none of them too.
    const place = PLACES[x]
    const other = PLACES[y]
    if (!place || !other) return undefined
    if (place !== other) return place - other
    byCase ||= y - x
  }
  if (a.length === b.length) return byCase
  // The longer name comes after, unless what it has more is something ICU passes over.
  const longer = a.length > b.length ? a : b
  return PLACES[longer.charCodeAt(shared)] ? a.length - b.length : undefined
}

/** Inserts `name` into `names`, which is in list order, after any equal name. */
export function insertInListOrder(names: string[], name: string): void {
  let low = 0
  let high = names.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (comparePackageNames(names[mid], name) <= 0) low = mid + 1
    else high = mid
  }
  names.splice(low, 0, name)
}

/**
 * Whether npm accepts the name for a dependency. Names from before 2014 may have capitals, as
 * JSONStream does. The few with one of `!'()*` in them are not covered.
 */
export function isPackageName(name: string): boolean {
  return name.length <= 214 && /^(?:@[a-z\d~-][\w.~-]*\/_*)?[a-z\d~-][\w.~-]*$/i.test(name)
}

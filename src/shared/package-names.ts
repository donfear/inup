/** What npm allows in a name, or allowed once. */
const NAME_CHARACTERS = /^[a-z\d_.~@/!'()*-]*$/i

/** Those characters in the order of English rules, where a capital shares the place of its letter. */
const ENGLISH_ORDER = "_-!.'()@*/~0123456789abcdefghijklmnopqrstuvwxyz"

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
  if (NAME_CHARACTERS.test(a) && NAME_CHARACTERS.test(b)) return compareAsEnglish(a, b)
  return a.localeCompare(b, 'en') || Number(a > b) - Number(a < b)
}

/** `a.localeCompare(b, 'en')` for two names of `NAME_CHARACTERS`. */
function compareAsEnglish(a: string, b: string): number {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return ENGLISH_ORDER.indexOf(x[i]) - ENGLISH_ORDER.indexOf(y[i])
  }
  // Case only counts between names that are alike without it, and the small letter goes first,
  // against the order of the codes.
  return x.length - y.length || Number(a < b) - Number(a > b)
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

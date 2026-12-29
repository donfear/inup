/**
 * The order of the package.json files of a repository, the same on every machine: by folder, those
 * inside a folder right after its own.
 */
export function compareManifestPaths(a: string, b: string): number {
  const [x, y] = [orderKey(a), orderKey(b)]
  return Number(x > y) - Number(x < y)
}

/** A monorepo compares each path many times: declarations of a package mostly agree on the rest. */
const orderKeys = new Map<string, string>()

function orderKey(path: string): string {
  let key = orderKeys.get(path)
  if (key === undefined) {
    // A separator comes before every character of a name: `a/inner` before `a-b`.
    key = path.replace(/package\.json$/, '').replace(/[\\/]/g, '\0')
    orderKeys.set(path, key)
  }
  return key
}

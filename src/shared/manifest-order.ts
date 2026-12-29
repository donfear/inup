/**
 * The order of the package.json files of a repository, the same on every machine: by folder, those
 * inside a folder right after its own.
 */
export function compareManifestPaths(a: string, b: string): number {
  // A separator comes before every character of a name: `a/inner` before `a-b`.
  const [x, y] = [a, b].map((path) => path.replace(/package\.json$/, '').replace(/[\\/]/g, '\0'))
  return Number(x > y) - Number(x < y)
}

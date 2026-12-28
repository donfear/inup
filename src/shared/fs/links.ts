import { type Dirent, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isWithin, realFolder } from './paths'

export interface Link {
  path: string
  /** The real path of what it leads to. */
  target: string
}

/** Whether `findLinks` passes over a folder of that name. */
export const isPassedOver = (name: string) => name === 'node_modules' || name === '.git'

/**
 * The links below `top`, which has to be a real path, in the order of their paths. Folders behind a
 * link are not looked into, nor those that `enters` says no to.
 */
export function findLinks(top: string, enters: (folder: string) => boolean = () => true): Link[] {
  const links: Link[] = []
  const folders = [top]
  for (const folder of folders) {
    for (const entry of entriesOf(folder)) {
      if (isPassedOver(entry.name)) continue
      const path = join(folder, entry.name)
      if (entry.isSymbolicLink()) links.push({ path, target: realFolder(path) })
      else if (entry.isDirectory() && enters(path)) folders.push(path)
    }
  }
  return links.sort((a, b) => a.path.localeCompare(b.path, 'en'))
}

function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
  } catch {
    return [] // Not readable: nobody else gets there either.
  }
}

/** The other paths to the folder `dir`, a real path, that go through one of the links. */
export function pathsThrough(links: Link[], dir: string): { path: string; link: string }[] {
  return links
    .filter(({ path, target }) => {
      // A link to a folder around itself leads to everything again, without an end.
      return isWithin(target, dir) && !isWithin(target, path)
    })
    .map(({ path, target }) => ({ path: join(path, relative(target, dir)), link: path }))
}

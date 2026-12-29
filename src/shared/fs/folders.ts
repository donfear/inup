import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'

/*
 * Listing the folders of a project. It can have a hundred thousand of them, so a folder is listed
 * once for all who walk the same tree, and only what a walk looks at is passed on.
 */

/** A `package.json` in whatever case the disk has it: a Mac and Windows find it in any. */
export const isManifestName = (name: string) =>
  name.length === 'package.json'.length && name.toLowerCase() === 'package.json'

export interface FolderReader {
  /** The folders, the links and the package.json in a folder. Null when it can't be read. */
  (folder: string): Promise<Dirent[] | null>
  /**
   * Says that a second walk comes over the same folders: from now on a listing is kept for it.
   * With one walk nobody asks twice, and keeping them would only cost memory.
   */
  keep?: () => void
}

export const readFolder: FolderReader = async (folder) => {
  let entries: Dirent[]
  try {
    entries = await readdir(folder, { withFileTypes: true })
  } catch {
    return null
  }
  return entries.filter(
    (entry) => entry.isDirectory() || entry.isSymbolicLink() || isManifestName(entry.name)
  )
}

/**
 * For two walks over the same folders, such as the scan and the reading of the members: after
 * `keep`, who comes second gets what the first one read. Then it is forgotten, so that no more is
 * held than the one walk is ahead of the other.
 */
export function sharedFolderReader(): FolderReader {
  let known: Map<string, ReturnType<FolderReader>> | undefined
  const read: FolderReader = (folder) => {
    let entries = known?.get(folder)
    if (entries) {
      known?.delete(folder)
    } else {
      entries = readFolder(folder)
      known?.set(folder, entries)
    }
    return entries
  }
  read.keep = () => {
    known ??= new Map()
  }
  return read
}

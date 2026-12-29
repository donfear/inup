import { join, posix } from 'node:path'
import { readOptionalText } from './fs/io'
import type { PackageManager } from './types'

/*
 * Which folders a lockfile has the dependencies of: the members of its workspace, and the folders that
 * are dependencies. Only those names are searched for: reading a large pnpm-lock.yaml as YAML takes
 * seconds.
 */

export interface LockedFolders {
  /** Paths from the folder of the lockfile, as it writes them. */
  folders: string[]
  /** Whether the members are among them. yarn.lock of Yarn 1 and bun.lockb don't name them. */
  namesMembers: boolean
}

const UNNAMED: LockedFolders = { folders: [], namesMembers: false }
const named = (folders: string[]): LockedFolders => ({ folders, namesMembers: true })

const captured = (text: string, pattern: RegExp): string[] =>
  Array.from(text.matchAll(pattern), (match) => match[1])

function npmFolders(text: string): LockedFolders {
  const { packages = {} } = JSON.parse(text) as { packages?: object }
  // What is in node_modules is installed for somebody, and the links there lead to the others.
  return named(Object.keys(packages).filter((key) => key && !/(^|\/)node_modules\//.test(key)))
}

/** A YAML scalar of one line. */
const unquoted = (value: string) =>
  value.startsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value.replace(/^"|"$/g, '')

function pnpmFolders(text: string): LockedFolders {
  // pnpm can write two documents into one file, each with importers of its own.
  const importers = text.split(/^(?=\S)/m).filter((section) => section.startsWith('importers:'))
  const members = importers.flatMap((section) => captured(section, /^ {2}(\S.*?):(?: \{\})?\r?$/gm))
  const directories = captured(text, /resolution: \{directory: (.+?), type: directory\}/g)
  return named([...members, ...directories].map(unquoted))
}

function yarnFolders(text: string): LockedFolders {
  if (!/^__metadata:/m.test(text)) {
    return { folders: captured(text, /@file:([^",:\r\n]+)/g), namesMembers: false }
  }
  const resolutions = captured(text, /^ {2}resolution: "(.*)"\r?$/gm)
  return named(
    resolutions.flatMap((resolution) => {
      const member = /@workspace:(.+)$/.exec(resolution)
      if (member) return [member[1]]
      // A folder that is a dependency, as a path from the workspace that declares it.
      const folder = /@(?:file|portal):([^#]+?)(?:#|::).*locator=([^&]+)/.exec(resolution)
      const from = folder && /@workspace:(.+)$/.exec(decodeURIComponent(folder[2]))
      return folder && from ? [posix.join(from[1], folder[1])] : []
    })
  )
}

function bunFolders(text: string): LockedFolders {
  const start = text.search(/^ {2}"workspaces": \{/m)
  const [workspaces] = text.slice(start).split(/^ {2}\}/m)
  const members = start < 0 ? [] : captured(workspaces, /^ {4}("(?:[^"\\]|\\.)*"): \{/gm)
  const directories = captured(text, /\["(?:@[^@"/]+\/)?[^@"]+@file:([^"]+)"/g)
  return named([...members.map((key) => JSON.parse(key) as string).filter(Boolean), ...directories])
}

/** The lockfiles of each package manager, the one it takes first first. */
const LOCKFILES: Record<PackageManager, [string, (text: string) => LockedFolders][]> = {
  npm: [
    ['npm-shrinkwrap.json', npmFolders],
    ['package-lock.json', npmFolders],
  ],
  pnpm: [['pnpm-lock.yaml', pnpmFolders]],
  yarn: [['yarn.lock', yarnFolders]],
  bun: [
    ['bun.lock', bunFolders],
    ['bun.lockb', () => UNNAMED],
  ],
}

/** What the lockfile of `packageManager` in `root` names. Null when there is none. */
export function readLockedFolders(
  root: string,
  packageManager: PackageManager
): LockedFolders | null {
  for (const [file, foldersIn] of LOCKFILES[packageManager]) {
    try {
      const text = readOptionalText(join(root, file))
      if (text !== null) return foldersIn(text)
    } catch {
      return UNNAMED // There, and it doesn't tell. The install says what is wrong with it.
    }
  }
  return null
}

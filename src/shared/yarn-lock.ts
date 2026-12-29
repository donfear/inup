import * as semver from 'semver'

/** `"left@npm:^1.0.0, left@npm:^1.2.0":`, or a very long one as `? "…"` with the colon below it. */
const KEY = /^(?:\? )?"(.+)"\n?:/

interface Entry {
  /** A name and a range for each way in which this version was asked for. */
  descriptors: string[]
  /** Without the quotes: Yarn uses them where it needs them, which differs between its versions. */
  lines: string[]
}

/**
 * What the yarn.lock of Yarn 2 and newer says about the versions that are installed. With
 * Plug'n'Play nothing else does, because there is no `node_modules`.
 */
export class YarnLock {
  private readonly byName = new Map<string, Set<Entry>>()
  /** The project's own packages, by their path from its root. */
  private readonly members = new Map<string, Entry>()

  /** @param hasResolutions Whether the package.json of the root has `resolutions`. */
  constructor(
    text: string,
    private readonly hasResolutions: boolean
  ) {
    for (const block of text.replaceAll('\r', '').split('\n\n')) {
      const descriptors = KEY.exec(block)?.[1].split(', ') ?? []
      const entry = { descriptors, lines: block.replaceAll('"', '').split('\n') }
      for (const descriptor of descriptors) {
        const at = descriptor.indexOf('@', 1)
        const [name, range] = [descriptor.slice(0, at), descriptor.slice(at + 1)]
        this.byName.set(name, (this.byName.get(name) ?? new Set()).add(entry))
        if (range.startsWith('workspace:')) this.members.set(range.slice(10), entry)
      }
    }
  }

  /**
   * The version of `name` that the package in `member` gets. Undefined when the file is not from an
   * install with this range, and when `resolutions` leave a choice: they can be for one member, and
   * the entry of its range is another one's then.
   */
  versionFor(member: string, name: string, range: string): string | undefined {
    const declared = [`    ${name}: npm:${range}`, `    ${name}: ${range}`]
    const own = this.members.get(member || '.')
    if (!own?.lines.some((line) => declared.includes(line))) return undefined

    const all = [...(this.byName.get(name) ?? [])]
    if (this.hasResolutions && all.length > 1) return undefined
    const [entry] =
      all.length === 1
        ? all
        : all.filter(({ descriptors }) => descriptors.includes(`${name}@npm:${range}`))
    if (!entry) return undefined

    const field = (key: string) =>
      entry.lines.find((line) => line.startsWith(`  ${key}: `))?.slice(key.length + 4)
    // A resolution can put another package or a folder in its place, with a version of its own.
    const isItself = [`${name}@npm:`, `${name}@patch:${name}@npm`].some((start) =>
      field('resolution')?.startsWith(start)
    )
    return (isItself && semver.valid(field('version'))) || undefined
  }
}

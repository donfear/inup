// What `pnpm lab upgrades` finds on main and nobody has fixed yet. One of these is counted, anything
// else makes the run fail. Whoever fixes one deletes its line: the run says when it is gone.

export interface Known {
  check: string
  /** What the smallest repository that shows it has, as `traitsOf` names it. */
  traits: string[]
  why: string
}

const known = (check: string, traits: string[], why: string): Known => ({ check, traits, why })

export const KNOWN: Known[] = [
  known('report', ['json'], '--apply --json does not say which upgrades it made'),
  known('should-have-stayed', ['symlink'], 'the scan follows links out of the repository'),
  known(
    'install',
    ['another package manager', 'project of its own'],
    "a nested project gets the root's package manager, not the one of its own lockfile"
  ),
  known(
    'install',
    ['project of its own', 'workspace'],
    'a nested project that is no member of the workspace is installed at its root'
  ),
  known(
    'not-upgraded',
    ['catalog', 'peerDependencies'],
    'a catalog entry counts as a peer range when a peerDependencies section is read first'
  ),
  known(
    'wrong-version',
    ['latest', 'prerelease'],
    '--target latest takes a prerelease to the release candidate of another major'
  ),
  ...['wrong-version', 'should-have-stayed'].map((check) =>
    known(
      check,
      ['below 1.0.0', 'ignoreMajor', 'pin'],
      'ignoreMajor does not hold an exact 0.x version in its minor'
    )
  ),
  known(
    'second-run',
    ['below 1.0.0', 'saveExact'],
    'an exact 0.x version goes past what ^ allows, so --save-exact moves on the second time'
  ),
]

/** The entry that explains a failure: it has everything the entry names, and maybe more. */
export const knownFailure = (check: string, traits: string[]): Known | undefined =>
  KNOWN.find((one) => one.check === check && one.traits.every((trait) => traits.includes(trait)))

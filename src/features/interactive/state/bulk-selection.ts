import type { PackageSelectionState } from '../../../shared/types'

/** What `m` (range) and `l` (latest) ask for. */
export type BulkTarget = 'range' | 'latest'

/**
 * What `m` or `l` picks for one row, or null when it leaves the row alone.
 *
 * Bulk selection skips peer rows (and leaves a manual peer choice as it is). Raising a peer
 * range's floor drops support for older hosts, so it should only happen when picked by hand.
 * The same goes for an upgrade that would leave a pinned pnpm patch unused: the install fails
 * until someone re-creates the patch, so that is a choice to make one package at a time.
 */
export function bulkOption(state: PackageSelectionState, target: BulkTarget): BulkTarget | null {
  if (state.type === 'peerDependencies') return null
  const option =
    target === 'latest' && state.hasMajorUpdate ? 'latest' : state.hasRangeUpdate ? 'range' : null
  return option && !state.patchHold?.[option] ? option : null
}

interface Press {
  target: BulkTarget
  /** The filter the list had when the key was pressed. */
  matches: (state: PackageSelectionState) => boolean
  /** With "vulnerable only" on, a row that is there can still turn up, as the audit goes on. */
  awaitsAudit: boolean
}

const keyOf = (press: Press | undefined): 'm' | 'l' | null =>
  press ? (press.target === 'range' ? 'm' : 'l') : null

/**
 * `m` and `l` say "all", but while packages load most rows are still to come. This remembers the
 * presses and gives each row that arrives what it would have got had it been there, until `u` or
 * until nothing more can turn up. It belongs to the list and not to the session, so it goes on while the
 * confirmation is open and after N.
 */
export class BulkSelection {
  private presses: Press[] = []
  /** How many of the presses a row is done with. */
  private readonly done = new Map<PackageSelectionState, number>()

  /** The key was pressed, and has been applied to `listed`: the rows its filter shows by now. */
  remember(
    target: BulkTarget,
    matches: Press['matches'],
    listed: PackageSelectionState[],
    awaitsAudit = false
  ): void {
    this.presses.push({ target, matches, awaitsAudit })
    for (const state of listed) this.done.set(state, this.presses.length)
  }

  /** Somebody chose for this row by hand, and that stays. */
  leave(state: PackageSelectionState): void {
    this.done.set(state, Number.POSITIVE_INFINITY)
  }

  /**
   * Applies what is remembered to the rows that came onto the list since. Those are new ones, and
   * with "vulnerable only" also ones the audit has just found something in. The last press that has
   * something for a row wins, as it does for the rows that were there.
   */
  apply(states: PackageSelectionState[]): void {
    for (const state of states) {
      for (let index = this.presses.length; index > (this.done.get(state) ?? 0); index--) {
        const { target, matches } = this.presses[index - 1]
        const option = matches(state) ? bulkOption(state, target) : null
        if (!option) continue
        state.selectedOption = option
        this.done.set(state, index)
      }
    }
  }

  forget(): void {
    this.presses = []
    this.done.clear()
  }

  /** The key pressed last, while it still counts for rows to come. */
  get active(): 'm' | 'l' | null {
    return keyOf(this.presses.at(-1))
  }

  /** The key that still counts once every package is there and only the audit goes on. */
  get awaitingAudit(): 'm' | 'l' | null {
    return keyOf(this.presses.filter((press) => press.awaitsAudit).at(-1))
  }
}

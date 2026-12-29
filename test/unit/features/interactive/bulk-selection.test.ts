import { describe, expect, it } from 'vitest'
import { BulkSelection } from '../../../../src/features/interactive/state'
import type { PackageSelectionState } from '../../../../src/shared/types'
import { makeSelectionState } from '../../../fixtures/selection-state-factory'

const everything = () => true
const row = (overrides?: Partial<PackageSelectionState>) => makeSelectionState(overrides)
const choices = (rows: PackageSelectionState[]) => rows.map((one) => one.selectedOption)

describe('BulkSelection', () => {
  it('gives a row that arrives what m or l would have given it', () => {
    const arrive = (target: 'range' | 'latest') => {
      const bulk = new BulkSelection()
      bulk.remember(target, everything, [])
      const rows = [
        row(),
        row({ hasMajorUpdate: false }),
        row({ hasRangeUpdate: false }),
        row({ type: 'peerDependencies' }),
        row({ patchHold: { range: 'a@1.0.0', latest: 'a@1.0.0' } }),
        row({ hasRangeUpdate: false, hasMajorUpdate: false, heldOnly: true }),
      ]
      bulk.apply(rows)
      return choices(rows)
    }
    expect(arrive('range')).toEqual(['range', 'range', 'none', 'none', 'none', 'none'])
    expect(arrive('latest')).toEqual(['latest', 'range', 'latest', 'none', 'none', 'none'])
  })

  it('does nothing before a press, and nothing after it was told to forget', () => {
    const bulk = new BulkSelection()
    const rows = [row()]
    bulk.apply(rows)
    bulk.remember('range', everything, [])
    bulk.forget()
    bulk.apply(rows)
    expect(choices(rows)).toEqual(['none'])
  })

  it('touches a row once: what was on the list, and what somebody changed since, stays', () => {
    const bulk = new BulkSelection()
    const listed = row({ selectedOption: 'latest' })
    bulk.remember('range', everything, [listed])
    const late = row()
    bulk.apply([listed, late])
    expect(choices([listed, late])).toEqual(['latest', 'range'])

    late.selectedOption = 'none'
    bulk.apply([listed, late])
    expect(choices([listed, late])).toEqual(['latest', 'none'])
  })

  it('leaves a row alone that somebody chose for, whatever a filter finds in it later', () => {
    const bulk = new BulkSelection()
    const [byHand, other] = [row({ selectedOption: 'latest' }), row()]
    bulk.leave(byHand)
    bulk.remember('range', everything, [])
    bulk.apply([byHand, other])
    expect(choices([byHand, other])).toEqual(['latest', 'range'])
  })

  it('replays several presses in their order, each for the rows its filter shows', () => {
    const bulk = new BulkSelection()
    // m for all, then l for the core packages only.
    bulk.remember('range', everything, [])
    bulk.remember('latest', ({ name }) => name === 'core', [])
    const rows = [row({ name: 'core' }), row({ name: 'other' })]
    bulk.apply(rows)
    expect(choices(rows)).toEqual(['latest', 'range'])

    // l, then m: a row without an update in range keeps what l gave it.
    const second = new BulkSelection()
    second.remember('latest', everything, [])
    second.remember('range', everything, [])
    const mixed = [row(), row({ hasRangeUpdate: false })]
    second.apply(mixed)
    expect(choices(mixed)).toEqual(['range', 'latest'])
  })

  it('waits for the audit when the key was pressed with "vulnerable only"', () => {
    const bulk = new BulkSelection()
    const rows = [row(), row()]
    bulk.remember('range', ({ vulnerability }) => vulnerability !== undefined, [])
    bulk.apply(rows)
    expect(choices(rows)).toEqual(['none', 'none'])

    rows[1].vulnerability = { count: 1, highestSeverity: 'high', advisories: [] }
    bulk.apply(rows)
    expect(choices(rows)).toEqual(['none', 'range'])
  })

  it('does not let an earlier press overrule a later one, when the audit comes in between', () => {
    const bulk = new BulkSelection()
    const late = row()
    bulk.remember('range', ({ vulnerability }) => vulnerability !== undefined, [])
    bulk.remember('latest', everything, [])
    bulk.apply([late])
    late.vulnerability = { count: 1, highestSeverity: 'high', advisories: [] }
    bulk.apply([late])
    expect(late.selectedOption).toBe('latest')
  })

  it('starts afresh after u: nothing from before holds a row back from a later press', () => {
    const bulk = new BulkSelection()
    const one = row()
    bulk.remember('range', everything, [one])
    bulk.forget()
    // The next press has nothing for it yet, as with "vulnerable only" before the audit.
    bulk.remember('range', everything, [])
    bulk.apply([one])
    expect(one.selectedOption).toBe('range')
  })

  it('names the key that waits for the audit, whatever was pressed since', () => {
    const bulk = new BulkSelection()
    expect(bulk.awaitingAudit).toBeNull()
    bulk.remember('range', everything, [], true)
    bulk.remember('latest', everything, [])
    expect(bulk.active).toBe('l')
    expect(bulk.awaitingAudit).toBe('m')
    bulk.forget()
    expect(bulk.awaitingAudit).toBeNull()
  })

  it('names the key that was pressed last', () => {
    const bulk = new BulkSelection()
    expect(bulk.active).toBeNull()
    bulk.remember('range', everything, [])
    expect(bulk.active).toBe('m')
    bulk.remember('latest', everything, [])
    expect(bulk.active).toBe('l')
    bulk.forget()
    expect(bulk.active).toBeNull()
  })
})

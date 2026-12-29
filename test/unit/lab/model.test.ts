import { describe, expect, it } from 'vitest'
import { PickerModel } from '../../lab/model.mts'
import { type PickerRow, readPicker } from '../../lab/picker.mts'

const row = (name: string, range: string | null, latest: string | null, badges: string[] = []) =>
  ({
    ...{ y: 0, name, cut: false, focused: false, chosen: 'current', current: '^1.0.0' },
    ...{ range, latest, badges, dots: [] },
  }) as PickerRow

const ROWS = [
  row('@acme/peer', '^1.1.0', '^2.0.0', ['P']),
  row('alpha', '^1.1.0', '^2.0.0'),
  row('beta', null, '^3.0.0', ['HIGH', 'D']),
]

/** What is chosen after pressing `keys`, as `name version`. */
function choose(...keys: string[]): string[] {
  const model = new PickerModel(ROWS, () => 2)
  for (const key of keys) model.press(key)
  return model.selection().map(({ row, to }) => `${row.name} ${to}`)
}

describe('PickerModel', () => {
  it('follows the key table in the README', () => {
    expect(choose('down', 'space')).toEqual(['alpha ^1.1.0'])
    expect(choose('down', 'space', 'space')).toEqual([])
    expect(choose('down', 'right', 'right')).toEqual(['alpha ^2.0.0'])
    expect(choose('down', 'left')).toEqual(['alpha ^2.0.0'])
    expect(choose('up', 'right')).toEqual(['beta ^3.0.0']) // no update in range to stop at
    expect(choose('m')).toEqual(['alpha ^1.1.0']) // no peers, and nothing for beta
    expect(choose('l')).toEqual(['alpha ^2.0.0', 'beta ^3.0.0'])
    expect(choose('l', 'u')).toEqual([])
    expect(choose('v', 'space')).toEqual(['beta ^3.0.0'])
    expect(choose('d', 'G', 'space')).toEqual(['alpha ^1.1.0'])
    expect(choose('/', 'b', 'e', 't', 'enter', 'l', 'esc')).toEqual(['beta ^3.0.0'])
    expect(choose('i', 'down', 'space', 'i', 'space')).toEqual(['@acme/peer ^1.1.0'])
  })

  it('shows what a cooldown holds back with c, and never selects it', () => {
    const model = new PickerModel(ROWS, () => 2, [row('alpine', null, null, ['HELD'])])
    const names = () => model.visible().map(({ name }) => name)
    expect(names()).toEqual(['@acme/peer', 'alpha', 'beta'])
    for (const key of ['down', 'c']) model.press(key)
    expect(names()).toEqual(['@acme/peer', 'alpha', 'alpine', 'beta'])
    for (const key of ['down', 'down', 'space', 'l']) model.press(key)
    expect(model.selection().map(({ row }) => row.name)).toEqual(['alpha', 'beta'])
    model.press('c')
    expect(names()).toEqual(['@acme/peer', 'alpha', 'beta'])
  })

  it('knows which keys end the picker', () => {
    const model = new PickerModel(ROWS, () => 2)
    expect(model.wouldLeave('q')).toBe(true)
    expect(model.wouldLeave('enter')).toBe(false) // nothing is selected
    model.press('space')
    expect(model.wouldLeave('enter')).toBe(true)
    model.press('/')
    expect(model.wouldLeave('q')).toBe(false)
  })

  it('says where the screen differs from what it expects', () => {
    const model = new PickerModel(ROWS.slice(1), () => 2)
    const screen = [
      '  inup (npm)',
      '  Showing all 2 packages  Enter Confirm',
      '❯ alpha ------- ● ^1.0.0 ---   ○ ^1.1.0 ---   ○ ^2.0.0 ---',
      '  beta --- [HIGH][D] ● ^1.0.0 ---                  ○ ^3.0.0 ---',
    ]
    expect(model.compare(readPicker(screen, true))).toEqual([])
    model.press('down')
    model.press('space')
    expect(model.compare(readPicker(screen, true)).map((one) => one.detail)).toEqual([
      'the number selected is 0, expected 1',
      'the package under the cursor is alpha, expected beta',
      'row 1 from the cursor is beta, expected undefined',
    ])
    model.press('i')
    expect(model.compare(readPicker(screen, true))[0].detail).toBe('the i box did not open')
  })
})

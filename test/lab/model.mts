import { compareNames, type Finding } from './checks.mts'
import { type Picker, type PickerRow, standsFor } from './picker.mts'

const byName = (a: PickerRow, b: PickerRow) => compareNames(a.name, b.name)

/**
 * What the picker should do with each key, written from the key table in the README and not from
 * inup's code. It follows along key by key, and `compare` says where the screen disagrees.
 */
export class PickerModel {
  private readonly rows: PickerRow[]
  private readonly choice = new Map<PickerRow, 'current' | 'range' | 'latest'>()
  private readonly hidden = new Set<string>()
  private cursor = 0
  private query = ''
  private searching = false
  private onlyVulnerable = false
  private readonly held: PickerRow[]
  private showHeld = false
  /** The key that closes the box that is open, besides Esc and q. */
  private box: string | null = null
  private readonly pageSize: () => number

  /**
   * @param rows The whole list as first shown, after checkRows has found nothing wrong with it.
   * @param held What `c` adds: packages a cooldown holds back completely.
   */
  constructor(rows: PickerRow[], pageSize: () => number, held: PickerRow[] = []) {
    this.rows = held.length === 0 ? rows : [...rows, ...held].sort(byName)
    this.held = held
    this.pageSize = pageSize
    for (const row of this.rows) this.choice.set(row, row.chosen ?? 'current')
  }

  visible(): PickerRow[] {
    return this.rows.filter(
      (row) =>
        (this.showHeld || !this.held.includes(row)) &&
        row.name.toLowerCase().includes(this.query.toLowerCase()) &&
        !row.badges.some((badge) => this.hidden.has(badge)) &&
        (!this.onlyVulnerable ||
          row.badges.some((badge) => ['CRIT', 'HIGH', 'MOD', 'LOW', 'INFO'].includes(badge)))
    )
  }

  get chosen(): number {
    return [...this.choice.values()].filter((choice) => choice !== 'current').length
  }

  /** The rows Enter would upgrade, and to what. */
  selection(): { row: PickerRow; column: 'range' | 'latest'; to: string }[] {
    return this.rows.flatMap((row) => {
      const column = this.choice.get(row) ?? 'current'
      const to = column === 'current' ? null : row[column]
      return column === 'current' || to === null ? [] : [{ row, column, to }]
    })
  }

  /** Whether the key would end the picker: quit it, or go on to the confirmation. */
  wouldLeave(key: string): boolean {
    if (this.box !== null || this.searching) return false
    return key === 'q' || (key === 'enter' && this.chosen > 0)
  }

  press(key: string): void {
    if (this.box !== null) {
      if (key === this.box || key === 'esc' || key === 'q') this.box = null
      else if (this.box === 't' && key === 'enter') this.box = null
      return
    }
    const rows = this.visible()
    const last = Math.max(0, rows.length - 1)
    const row = rows[this.cursor]
    if (key === 'up' || (key === 'k' && !this.searching)) {
      this.cursor = this.cursor === 0 ? last : this.cursor - 1
    } else if (key === 'down' || (key === 'j' && !this.searching)) {
      this.cursor = this.cursor === last ? 0 : this.cursor + 1
    } else if (key === 'left' || key === 'right') {
      if (row) this.cycle(row, key === 'right' ? 1 : -1)
    } else if (this.searching) {
      this.type(key)
    } else {
      this.command(key, rows, last)
    }
  }

  private cycle(row: PickerRow, step: number): void {
    const stops = (['current', 'range', 'latest'] as const).filter(
      (column) => column === 'current' || row[column] !== null
    )
    const at = stops.indexOf(this.choice.get(row) ?? 'current')
    this.choice.set(row, stops[(at + step + stops.length) % stops.length])
  }

  private type(key: string): void {
    if (key === 'esc' || key === 'enter') {
      this.searching = false
      if (key === 'esc') this.search('')
    } else if (key === 'backspace') this.search(this.query.slice(0, -1))
    else if (key === 'space') this.search(`${this.query} `)
    else if (key.length === 1) this.search(this.query + key)
  }

  private search(query: string): void {
    this.query = query
    this.cursor = 0
  }

  private command(key: string, rows: PickerRow[], last: number): void {
    const row = rows[this.cursor]
    switch (key) {
      case 'g':
      case 'home':
        this.cursor = 0
        break
      case 'G':
      case 'end':
        this.cursor = last
        break
      case 'pageup':
        this.cursor = Math.max(0, this.cursor - this.pageSize())
        break
      case 'pagedown':
        this.cursor = Math.min(last, this.cursor + this.pageSize())
        break
      case 'space':
        if (!row) break
        if (this.choice.get(row) !== 'current') this.choice.set(row, 'current')
        else if (row.range !== null) this.choice.set(row, 'range')
        else if (row.latest !== null) this.choice.set(row, 'latest')
        break
      case 'm':
      case 'l':
        for (const one of rows) {
          if (one.badges.includes('P')) continue
          if (key === 'l' && one.latest !== null) this.choice.set(one, 'latest')
          else if (one.range !== null) this.choice.set(one, 'range')
        }
        break
      case 'u':
        for (const one of this.rows) this.choice.set(one, 'current')
        break
      case 'd':
      case 'p':
      case 'o': {
        const badge = key.toUpperCase()
        if (!this.hidden.delete(badge)) this.hidden.add(badge)
        this.cursor = 0
        break
      }
      case 'c':
        this.showHeld = !this.showHeld
        this.cursor = 0
        break
      case 's':
      case 'v':
        this.onlyVulnerable = !this.onlyVulnerable
        this.cursor = 0
        break
      case '/':
        this.searching = true
        break
      case 'esc':
        if (this.query) this.search('')
        break
      case 'i':
        if (row) this.box = 'i'
        break
      case 't':
      case '?':
      case '!':
        this.box = key
        break
    }
  }

  compare(picker: Picker): Finding[] {
    if (this.box !== null || picker.view !== 'list') {
      const open = picker.view === 'modal'
      if (open === (this.box !== null)) return []
      const detail = open
        ? 'a box is open that should be closed'
        : `the ${this.box} box did not open`
      return [{ check: 'wrong-view', detail }]
    }
    const findings: Finding[] = []
    const differ = (what: string, shown: unknown, right: unknown) => {
      if (shown !== right) {
        findings.push({ check: 'wrong-result', detail: `${what} is ${shown}, expected ${right}` })
      }
    }
    const rows = this.visible()
    if (picker.total !== null) differ('the number of rows', picker.total, rows.length)
    differ('the search', picker.search ?? '', this.query)
    // The one-time hint takes the place of the line that has the count.
    if (picker.status) differ('the number selected', picker.selected, this.chosen)
    // Every row on the screen, matched up by its distance to the cursor.
    const focused = picker.rows.find((row) => row.focused)
    if (!focused) {
      differ('the package under the cursor', undefined, rows[this.cursor]?.name)
      return findings
    }
    for (const row of picker.rows) {
      const distance = row.y - focused.y
      const right = rows[this.cursor + distance]
      if (!right || !standsFor(row.name, right.name)) {
        const what =
          distance === 0 ? 'the package under the cursor' : `row ${distance} from the cursor`
        differ(what, row.name, right?.name)
      } else differ(`the choice for ${right.name}`, row.chosen, this.choice.get(right))
    }
    return findings
  }
}
